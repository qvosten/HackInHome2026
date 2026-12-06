// Package reserve implements the rules of the local material reservation workflow.
package reserve

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"maps"
	"slices"
	"strings"
	"unicode/utf8"
)

const (
	maxRequests  = 500
	maxMaterials = 100
	maxItems     = 20
	// The browser and Go must represent the same integer for every quantity.
	maxQuantity int64 = 9_007_199_254_740_991
)

type Quantities map[string]int64

type Request struct {
	ID        string     `json:"id"`
	Priority  int        `json:"priority"`
	Items     Quantities `json:"items"`
	Warehouse string     `json:"warehouse,omitempty"`
}

type Warehouses map[string]Quantities

type input struct {
	Stock      Quantities `json:"stock"`
	Warehouses Warehouses `json:"warehouses"`
	Requests   []Request  `json:"requests"`
}

type Status string

const (
	Reserved  Status = "reserved"
	Waiting   Status = "waiting"
	Cancelled Status = "cancelled"
)

type RequestView struct {
	Request
	Status    Status     `json:"status"`
	Deficit   Quantities `json:"deficit"`
	Transfers []Transfer `json:"transfers,omitempty"`
}

type Transfer struct {
	From     string `json:"from"`
	To       string `json:"to"`
	Material string `json:"material"`
	Quantity int64  `json:"quantity"`
}

type WarehouseView struct {
	Stock     Quantities `json:"stock"`
	FreeStock Quantities `json:"free_stock"`
}

type Snapshot struct {
	Stock      Quantities               `json:"stock"`
	FreeStock  Quantities               `json:"free_stock"`
	Requests   []RequestView            `json:"requests"`
	Warehouses map[string]WarehouseView `json:"warehouses,omitempty"`
}

type ExportRequest struct {
	ID        string     `json:"id"`
	Status    Status     `json:"status"`
	Deficit   Quantities `json:"shortages"`
	Warehouse string     `json:"warehouse,omitempty"`
	Transfers []Transfer `json:"transfers,omitempty"`
}

type Export struct {
	FreeStock  Quantities      `json:"free_stock"`
	Requests   []ExportRequest `json:"requests"`
	Warehouses Warehouses      `json:"warehouses,omitempty"`
}

type Cancellation struct {
	ID            string   `json:"id"`
	NewlyReserved []string `json:"newly_reserved"`
}

var (
	ErrUnknownRequest = errors.New("заявка не найдена")
	ErrNotReserved    = errors.New("отменить можно только действующий резерв")
)

// Session owns one working dataset. Callers must serialize mutations.
type Session struct {
	stock      Quantities
	warehouses Warehouses
	locations  []string
	requests   []RequestView
}

type StockEdit struct {
	Warehouse string `json:"warehouse"`
	Code      string `json:"code"`
	Quantity  *int64 `json:"quantity"`
}

// A missing quantity must never be interpreted as a delete. Only an
// explicit null means that the user chose "Убрать".
func (edit *StockEdit) UnmarshalJSON(raw []byte) error {
	var wire struct {
		Warehouse string          `json:"warehouse"`
		Code      string          `json:"code"`
		Quantity  json.RawMessage `json:"quantity"`
	}
	decoder := json.NewDecoder(bytes.NewReader(raw))
	decoder.DisallowUnknownFields()
	if err := decoder.Decode(&wire); err != nil {
		return err
	}
	if wire.Quantity == nil {
		return errors.New("В изменении остатка отсутствует quantity.")
	}
	next := StockEdit{Warehouse: wire.Warehouse, Code: wire.Code}
	if err := json.Unmarshal(wire.Quantity, &next.Quantity); err != nil {
		return err
	}
	*edit = next
	return nil
}

// DecodeCommand accepts exactly one unambiguous command or list of edits.
func DecodeCommand(raw []byte, target any) error {
	if !utf8.Valid(raw) || !json.Valid(raw) {
		return errors.New("Ожидается один документ JSON в UTF-8.")
	}
	if err := checkJSON(raw, false); err != nil {
		return err
	}
	decoder := json.NewDecoder(bytes.NewReader(raw))
	decoder.DisallowUnknownFields()
	return decoder.Decode(target)
}

func (s *Session) EditStock(edits []StockEdit) error {
	if len(edits) == 0 {
		return errors.New("Укажите изменения остатков.")
	}
	warehouses := make(Warehouses, len(s.warehouses))
	for name, stock := range s.warehouses {
		warehouses[name] = maps.Clone(stock)
	}
	seen := make(map[[2]string]bool)
	for _, edit := range edits {
		key := [2]string{edit.Warehouse, edit.Code}
		if seen[key] {
			return fmt.Errorf("Остаток материала %q указан несколько раз для одного склада.", edit.Code)
		}
		seen[key] = true
		stock, ok := warehouses[edit.Warehouse]
		if !ok {
			return fmt.Errorf("Склад %q не найден.", edit.Warehouse)
		}
		if !validLabel(edit.Code) {
			return errors.New("Укажите непустой код материала без пробелов по краям.")
		}
		if edit.Quantity == nil {
			delete(stock, edit.Code)
		} else {
			stock[edit.Code] = *edit.Quantity
		}
	}
	data := input{Warehouses: warehouses}
	if s.locations[0] == "" {
		data = input{Stock: warehouses[""]}
	}
	warehouses, totals, err := validateStock(data)
	if err != nil {
		return err
	}
	s.warehouses, s.stock = warehouses, totals
	for i := range s.requests {
		request := &s.requests[i]
		if request.Status != Cancelled {
			request.Status = Waiting
			request.Transfers = nil
		}
	}
	s.allocate()
	return nil
}

func Load(raw []byte) (*Session, error) {
	data, err := parse(raw)
	if err != nil {
		return nil, locateImportError(raw, err)
	}
	warehouses, totals, err := validateStock(data)
	if err != nil {
		return nil, locateImportError(raw, err)
	}
	if err := validateRequests(data, totals); err != nil {
		return nil, locateImportError(raw, err)
	}
	slices.SortFunc(data.Requests, compareRequests)
	session := &Session{
		stock: totals, warehouses: warehouses, locations: sortedCodes(warehouses),
		requests: make([]RequestView, 0, len(data.Requests)),
	}
	for _, request := range data.Requests {
		session.requests = append(session.requests, RequestView{Request: request, Status: Waiting})
	}
	session.allocate()
	return session, nil
}

func parse(raw []byte) (input, error) {
	var data input
	if !utf8.Valid(raw) {
		return input{}, errors.New("Сохраните файл в кодировке UTF-8.")
	}
	raw = bytes.TrimPrefix(raw, []byte{0xef, 0xbb, 0xbf})
	// Inspect keys and token types before decoding maps. Otherwise repeated
	// keys silently overwrite quantities and even entire queues.
	if !json.Valid(raw) {
		decoder := json.NewDecoder(bytes.NewReader(raw))
		if err := decoder.Decode(new(json.RawMessage)); err != nil {
			return input{}, describeJSONError(raw, err)
		}
		end := int(decoder.InputOffset())
		trailing := bytes.TrimLeft(raw[end:], " \t\r\n")
		return input{}, atOffset(errors.New("Файл должен содержать один JSON-объект."), len(raw)-len(trailing))
	}
	if err := checkJSON(raw, true); err != nil {
		return input{}, err
	}
	if err := json.Unmarshal(raw, &data); err != nil {
		return input{}, err
	}
	if data.Requests == nil {
		return input{}, atPath(errors.New("Добавьте поле «requests» с массивом заявок. Если заявок нет, укажите пустой массив []."), "requests")
	}
	return data, nil
}

func describeJSONError(raw []byte, err error) error {
	if errors.Is(err, io.EOF) {
		return errors.New("Файл пуст. Выберите JSON с остатками и заявками.")
	}
	var syntaxError *json.SyntaxError
	if errors.As(err, &syntaxError) {
		return atOffset(errors.New("Ошибка чтения JSON. Проверьте кавычки, запятые и скобки."), int(syntaxError.Offset)-1)
	}
	if errors.Is(err, io.ErrUnexpectedEOF) {
		return atOffset(errors.New("JSON обрывается до конца файла. Проверьте закрывающие кавычки и скобки."), len(raw))
	}
	return err
}

func validateStock(data input) (Warehouses, Quantities, error) {
	if data.Stock == nil && data.Warehouses == nil {
		return nil, nil, errors.New("Добавьте «stock» для остатков одного склада или «warehouses» для нескольких складов.")
	}
	if data.Stock != nil && data.Warehouses != nil {
		return nil, nil, atPath(errors.New("В файле одновременно указаны «stock» и «warehouses». Оставьте одно из этих полей."), "warehouses")
	}
	stockSection := "warehouses"
	warehouses := data.Warehouses
	if data.Stock != nil {
		stockSection = "stock"
		warehouses = Warehouses{"": data.Stock}
	} else if len(warehouses) == 0 {
		return nil, nil, atPath(errors.New("Добавьте хотя бы один склад в «warehouses»."), "warehouses")
	}

	totals := Quantities{}
	for _, warehouse := range sortedCodes(warehouses) {
		stock := warehouses[warehouse]
		path := sourcePath{stockSection}
		if data.Warehouses != nil {
			path = append(path, warehouse)
			if !validLabel(warehouse) {
				return nil, nil, atPath(fmt.Errorf("Код склада %q должен быть непустым и без пробелов по краям.", warehouse), path...)
			}
		}
		if stock == nil {
			return nil, nil, atPath(fmt.Errorf("У склада %q должен быть объект с остатками. Для пустого склада укажите {}.", warehouse), path...)
		}
		for _, code := range sortedCodes(stock) {
			quantity := stock[code]
			if !validLabel(code) {
				return nil, nil, atPath(fmt.Errorf("Код материала %q должен быть непустым и без пробелов по краям.", code), append(path, code)...)
			}
			if quantity < 0 {
				return nil, nil, atPath(fmt.Errorf("Остаток материала %q должен быть неотрицательным. Указано %d.", code, quantity), append(path, code)...)
			}
			if quantity > maxQuantity-totals[code] {
				return nil, nil, atPath(fmt.Errorf("Суммарный остаток материала %q превышает %d.", code, maxQuantity), append(path, code)...)
			}
			totals[code] += quantity
		}
	}
	if len(totals) > maxMaterials {
		return nil, nil, atPath(fmt.Errorf("Допустимо до %d разных материалов. В файле указано %d.", maxMaterials, len(totals)), stockSection)
	}
	return warehouses, totals, nil
}

func validateRequests(data input, totals Quantities) error {
	if len(data.Requests) > maxRequests {
		return atPath(fmt.Errorf("Допустимо до %d заявок. В файле указано %d.", maxRequests, len(data.Requests)), "requests", maxRequests)
	}
	ids := make(map[string]bool, len(data.Requests))
	for index, request := range data.Requests {
		if !validLabel(request.ID) || request.ID == "." || request.ID == ".." {
			return atPath(fmt.Errorf("Заявка на позиции %d. Укажите непустой номер в поле «id», без пробелов по краям. Значения «.» и «..» недопустимы.", index+1), "requests", index, "id")
		}
		if ids[request.ID] {
			return atPath(fmt.Errorf("Номер заявки %q встречается несколько раз.", request.ID), "requests", index, "id")
		}
		ids[request.ID] = true
		if request.Priority < 1 || request.Priority > 3 {
			return atPath(fmt.Errorf("У заявки %q приоритет в поле «priority» должен быть 1, 2 или 3.", request.ID), "requests", index, "priority")
		}
		if len(request.Items) == 0 || len(request.Items) > maxItems {
			return atPath(fmt.Errorf("У заявки %q ожидается от 1 до %d позиций в «items». Указано %d.", request.ID, maxItems, len(request.Items)), "requests", index, "items")
		}
		if data.Warehouses != nil {
			if request.Warehouse == "" {
				return atPath(fmt.Errorf("Укажите склад назначения в поле «warehouse» заявки %q.", request.ID), "requests", index, "warehouse")
			}
			if _, exists := data.Warehouses[request.Warehouse]; !exists {
				return atPath(fmt.Errorf("У заявки %q указан склад %q, которого нет в «warehouses».", request.ID, request.Warehouse), "requests", index, "warehouse")
			}
		} else if request.Warehouse != "" {
			return atPath(fmt.Errorf("Уберите поле «warehouse» из заявки %q. Оно используется в файлах с «warehouses».", request.ID), "requests", index, "warehouse")
		}
		for _, code := range sortedCodes(request.Items) {
			quantity := request.Items[code]
			if _, exists := totals[code]; !exists {
				return atPath(fmt.Errorf("Материал %q из заявки %q отсутствует на складах. Проверьте код или добавьте материал в остатки.", code, request.ID), "requests", index, "items", code)
			}
			if quantity <= 0 || quantity > maxQuantity {
				return atPath(fmt.Errorf("Количество материала %q в заявке %q должно быть целым числом от 1 до %d. Указано %d.", code, request.ID, maxQuantity, quantity), "requests", index, "items", code)
			}
		}
	}
	return nil
}

func validLabel(value string) bool {
	return value != "" && strings.TrimSpace(value) == value
}

func sortedCodes[V any](values map[string]V) []string {
	codes := make([]string, 0, len(values))
	for code := range values {
		codes = append(codes, code)
	}
	slices.Sort(codes)
	return codes
}

func compareRequests(a, b Request) int {
	if a.Priority != b.Priority {
		return a.Priority - b.Priority
	}
	return compareRequestIDs(a.ID, b.ID)
}

func compareRequestIDs(a, b string) int {
	// IDs with the same prefix compare by their trailing number. Textual
	// comparison breaks ties between spellings such as R02 and R2.
	aPrefix, aNumber := splitNumber(a)
	bPrefix, bNumber := splitNumber(b)
	if order := strings.Compare(aPrefix, bPrefix); order != 0 {
		return order
	}
	if len(aNumber) != len(bNumber) {
		return len(aNumber) - len(bNumber)
	}
	if order := strings.Compare(aNumber, bNumber); order != 0 {
		return order
	}
	return strings.Compare(a, b)
}

func splitNumber(id string) (string, string) {
	start := len(id)
	for start > 0 && id[start-1] >= '0' && id[start-1] <= '9' {
		start--
	}
	return id[:start], strings.TrimLeft(id[start:], "0")
}

type availability struct {
	total      Quantities
	warehouses Warehouses
}

func (s *Session) freeStock() availability {
	free := availability{total: maps.Clone(s.stock), warehouses: make(Warehouses, len(s.warehouses))}
	for name, stock := range s.warehouses {
		free.warehouses[name] = maps.Clone(stock)
	}
	for _, request := range s.requests {
		if request.Status != Reserved {
			continue
		}
		localItems := maps.Clone(request.Items)
		for _, transfer := range request.Transfers {
			localItems[transfer.Material] -= transfer.Quantity
			free.warehouses[transfer.From][transfer.Material] -= transfer.Quantity
		}
		subtract(free.warehouses[request.Warehouse], localItems)
		subtract(free.total, request.Items)
	}
	return free
}

func (s *Session) allocate() []string {
	free := s.freeStock()
	var accepted []*RequestView
	for index := range s.requests {
		request := &s.requests[index]
		if request.Status != Waiting || !fits(request.Items, free.total) {
			continue
		}
		subtract(free.total, request.Items)
		accepted = append(accepted, request)
	}

	free.planTransfers(accepted, s.locations)
	reserved := make([]string, 0, len(accepted))
	for _, request := range accepted {
		request.Status = Reserved
		reserved = append(reserved, request.ID)
	}
	return reserved
}

func fits(items, free Quantities) bool {
	for code, needed := range items {
		if free[code] < needed {
			return false
		}
	}
	return true
}

func subtract(free, items Quantities) {
	for code, quantity := range items {
		if quantity > 0 {
			free[code] -= quantity
		}
	}
}

// Use available stock at every destination before any warehouse acts as a
// donor. With direct transfers of equal cost per unit, this is the minimum
// amount that needs to move for the selected requests.
func (free availability) planTransfers(accepted []*RequestView, locations []string) {
	type shortfall struct {
		request  *RequestView
		material string
		quantity int64
	}

	var shortfalls []shortfall
	for _, request := range accepted {
		local := free.warehouses[request.Warehouse]
		for _, code := range sortedCodes(request.Items) {
			needed := request.Items[code]
			own := min(needed, local[code])
			if own > 0 {
				local[code] -= own
			}
			if needed > own {
				shortfalls = append(shortfalls, shortfall{request, code, needed - own})
			}
		}
	}

	// Each shortage's destination has zero stock left for its material.
	// Admission has already guaranteed enough supply for all shortfalls.
	nextDonor := make(map[string]int)
	for _, shortage := range shortfalls {
		code := shortage.material
		index := nextDonor[code]
		for remaining := shortage.quantity; remaining > 0; {
			location := locations[index]
			stock := free.warehouses[location]
			if stock[code] == 0 {
				index++
				continue
			}
			quantity := min(remaining, stock[code])
			stock[code] -= quantity
			remaining -= quantity
			request := shortage.request
			request.Transfers = append(request.Transfers, Transfer{
				From: location, To: request.Warehouse, Material: code, Quantity: quantity,
			})
		}
		nextDonor[code] = index
	}
}

func (s *Session) Cancel(id string) (Cancellation, error) {
	for index := range s.requests {
		request := &s.requests[index]
		if request.ID != id {
			continue
		}
		if request.Status != Reserved {
			return Cancellation{}, ErrNotReserved
		}
		request.Status = Cancelled
		request.Transfers = nil
		return Cancellation{ID: id, NewlyReserved: s.allocate()}, nil
	}
	return Cancellation{}, ErrUnknownRequest
}

func (s *Session) Snapshot() Snapshot {
	free := s.freeStock()
	requests := make([]RequestView, 0, len(s.requests))
	for _, request := range s.requests {
		request.Items = maps.Clone(request.Items)
		request.Transfers = slices.Clone(request.Transfers)
		request.Deficit = Quantities{}
		if request.Status == Waiting {
			for code, needed := range request.Items {
				if short := needed - free.total[code]; short > 0 {
					request.Deficit[code] = short
				}
			}
		}
		requests = append(requests, request)
	}
	snapshot := Snapshot{Stock: maps.Clone(s.stock), FreeStock: free.total, Requests: requests}
	if s.locations[0] != "" {
		snapshot.Warehouses = make(map[string]WarehouseView, len(s.locations))
		for _, name := range s.locations {
			snapshot.Warehouses[name] = WarehouseView{
				Stock: maps.Clone(s.warehouses[name]), FreeStock: free.warehouses[name],
			}
		}
	}
	return snapshot
}

func (s *Session) Export() Export {
	snapshot := s.Snapshot()
	requests := make([]ExportRequest, 0, len(snapshot.Requests))
	for _, request := range snapshot.Requests {
		requests = append(requests, ExportRequest{
			ID: request.ID, Status: request.Status, Deficit: request.Deficit,
			Warehouse: request.Warehouse, Transfers: request.Transfers,
		})
	}
	// Sort the export copy only. Keep the live queue in priority order.
	slices.SortFunc(requests, func(a, b ExportRequest) int {
		return compareRequestIDs(a.ID, b.ID)
	})
	result := Export{FreeStock: snapshot.FreeStock, Requests: requests}
	if len(snapshot.Warehouses) > 0 {
		result.Warehouses = make(Warehouses, len(snapshot.Warehouses))
		for name, warehouse := range snapshot.Warehouses {
			result.Warehouses[name] = warehouse.FreeStock
		}
	}
	return result
}

type RequestEdit struct {
	Action  string   `json:"action"`
	ID      string   `json:"id"`
	Request *Request `json:"request"`
}

func (s *Session) EditRequest(e RequestEdit) error {
	index := slices.IndexFunc(s.requests, func(r RequestView) bool { return r.ID == e.ID })
	switch e.Action {
	case "delete", "update":
		if index < 0 {
			return ErrUnknownRequest
		}
	case "create":
		if len(s.requests) >= maxRequests {
			return errors.New("Допустимо до 500 заявок.")
		}
		index = -1
	default:
		return errors.New("Неизвестное действие.")
	}
	if e.Action == "delete" {
		s.requests = slices.Delete(s.requests, index, index+1)
	} else {
		if e.Request == nil {
			return errors.New("Укажите заявку.")
		}
		r := *e.Request
		data := input{Requests: []Request{r}}
		if s.locations[0] != "" {
			data.Warehouses = s.warehouses
		}
		if err := validateRequests(data, s.stock); err != nil {
			return err
		}
		for i, other := range s.requests {
			if i != index && other.ID == r.ID {
				return errors.New("Такой номер заявки уже есть.")
			}
		}
		r.Items = maps.Clone(r.Items)
		next := RequestView{Request: r, Status: Waiting}
		if index < 0 {
			s.requests = append(s.requests, next)
		} else {
			old := s.requests[index]
			if old.Status == Cancelled || (old.Warehouse == r.Warehouse && maps.Equal(old.Items, r.Items)) {
				next.Status, next.Transfers = old.Status, old.Transfers
			}
			s.requests[index] = next
		}
		slices.SortFunc(s.requests, func(a, b RequestView) int { return compareRequests(a.Request, b.Request) })
	}
	s.allocate()
	return nil
}
