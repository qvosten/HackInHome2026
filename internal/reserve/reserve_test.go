package reserve

import (
	"errors"
	"reflect"
	"strings"
	"testing"
)

func TestWaitingRequestLeavesMaterialsForLaterRequests(t *testing.T) {
	s := loadTest(t, `{
	  "stock": {"X": 1, "Y": 1, "Z": 0},
	  "requests": [
		{"id": "R10", "priority": 2, "items": {"X": 1}},
		{"id": "R2", "priority": 2, "items": {"X": 1}},
		{"id": "blocked", "priority": 1, "items": {"X": 1, "Y": 1, "Z": 1}}
	  ]
	}`)
	snapshot := s.Snapshot()
	checkRequests(t, snapshot, []string{"blocked", "R2", "R10"}, []Status{Waiting, Reserved, Waiting})
	if want := (Quantities{"X": 1, "Z": 1}); !reflect.DeepEqual(snapshot.Requests[0].Deficit, want) {
		t.Fatalf("deficit = %v, want %v", snapshot.Requests[0].Deficit, want)
	}
	if want := (Quantities{"X": 0, "Y": 1, "Z": 0}); !reflect.DeepEqual(snapshot.FreeStock, want) {
		t.Fatalf("free stock = %v, want %v", snapshot.FreeStock, want)
	}
}

func TestCancellationPreservesOtherHolders(t *testing.T) {
	s := loadTest(t, `{
	  "stock": {"X": 1, "Y": 1},
	  "requests": [
		{"id": "C", "priority": 3, "items": {"Y": 1}},
		{"id": "A", "priority": 1, "items": {"X": 1}},
		{"id": "B", "priority": 2, "items": {"X": 1, "Y": 1}}
	  ]
	}`)
	change, err := s.Cancel("A")
	if err != nil || len(change.NewlyReserved) != 0 {
		t.Fatalf("cancel A: %+v, %v", change, err)
	}
	snapshot := s.Snapshot()
	checkRequests(t, snapshot, []string{"A", "B", "C"}, []Status{Cancelled, Waiting, Reserved})
	if want := (Quantities{"Y": 1}); !reflect.DeepEqual(snapshot.Requests[1].Deficit, want) {
		t.Fatalf("deficit = %v, want %v", snapshot.Requests[1].Deficit, want)
	}
	if _, err := s.Cancel("A"); !errors.Is(err, ErrNotReserved) {
		t.Fatalf("cancel A again: %v", err)
	}
	if got := s.Snapshot(); !reflect.DeepEqual(got, snapshot) {
		t.Fatalf("second cancellation changed state: %+v", got)
	}
	change, err = s.Cancel("C")
	if err != nil || !reflect.DeepEqual(change.NewlyReserved, []string{"B"}) {
		t.Fatalf("cancel C: %+v, %v", change, err)
	}
}

func TestWarehouseShortageLeavesStockAvailableToLaterRequests(t *testing.T) {
	s := loadTest(t, `{
	  "warehouses": {"HOME": {"X": 1}, "NORTH": {"Y": 1}, "SOUTH": {"X": 1}},
	  "requests": [
	    {"id": "A", "priority": 1, "warehouse": "HOME", "items": {"X": 3, "Y": 1}},
	    {"id": "B", "priority": 2, "warehouse": "NORTH", "items": {"Y": 1}}
	  ]
	}`)
	snapshot := s.Snapshot()
	checkRequests(t, snapshot, []string{"A", "B"}, []Status{Waiting, Reserved})
	if !reflect.DeepEqual(snapshot.Requests[0].Deficit, Quantities{"X": 1, "Y": 1}) {
		t.Fatalf("deficit = %v", snapshot.Requests[0].Deficit)
	}
	if snapshot.Warehouses["HOME"].FreeStock["X"] != 1 || snapshot.Warehouses["SOUTH"].FreeStock["X"] != 1 {
		t.Fatalf("the waiting request held stock: %+v", snapshot.Warehouses)
	}
	if len(snapshot.Requests[0].Transfers) != 0 || len(snapshot.Requests[1].Transfers) != 0 {
		t.Fatalf("unexpected transfers: %+v", snapshot.Requests)
	}
}

func TestWarehousePlanningMinimizesTransferredUnits(t *testing.T) {
	s := loadTest(t, `{
	  "warehouses": {"ALPHA": {"A": 1}, "BETA": {"A": 2}, "SITE": {"A": 0}},
	  "requests": [
	    {"id": "R1", "priority": 1, "warehouse": "SITE", "items": {"A": 2}},
	    {"id": "R2", "priority": 2, "warehouse": "ALPHA", "items": {"A": 1}},
	    {"id": "R3", "priority": 3, "warehouse": "BETA", "items": {"A": 1}}
	  ]
	}`)
	snapshot := s.Snapshot()
	checkRequests(t, snapshot, []string{"R1", "R2", "R3"}, []Status{Reserved, Reserved, Waiting})
	want := []Transfer{{From: "BETA", To: "SITE", Material: "A", Quantity: 2}}
	if !reflect.DeepEqual(snapshot.Requests[0].Transfers, want) ||
		snapshot.Requests[1].Warehouse != "ALPHA" || len(snapshot.Requests[1].Transfers) != 0 {
		t.Fatalf("expected exactly two transferred units and local ALPHA usage: %+v", snapshot.Requests)
	}
	change, err := s.Cancel("R1")
	if err != nil || !reflect.DeepEqual(change.NewlyReserved, []string{"R3"}) {
		t.Fatalf("cancel R1: %+v, %v", change, err)
	}
	after := s.Snapshot()
	checkRequests(t, after, []string{"R1", "R2", "R3"}, []Status{Cancelled, Reserved, Reserved})
	if !reflect.DeepEqual(after.Requests[1], snapshot.Requests[1]) || len(after.Requests[2].Transfers) != 0 ||
		after.Warehouses["BETA"].FreeStock["A"] != 1 || after.FreeStock["A"] != 1 {
		t.Fatalf("unexpected distribution after cancellation: %+v", after)
	}
}

func TestCancellationReplansNewlyReservedRequestsTogether(t *testing.T) {
	s := loadTest(t, `{
	  "warehouses": {"ALPHA": {"A": 1}, "BETA": {"A": 2}, "SITE": {"A": 0}},
	  "requests": [
	    {"id": "R0", "priority": 1, "warehouse": "SITE", "items": {"A": 3}},
	    {"id": "R1", "priority": 2, "warehouse": "SITE", "items": {"A": 2}},
	    {"id": "R2", "priority": 2, "warehouse": "ALPHA", "items": {"A": 1}}
	  ]
	}`)
	change, err := s.Cancel("R0")
	if err != nil || !reflect.DeepEqual(change.NewlyReserved, []string{"R1", "R2"}) {
		t.Fatalf("cancel R0: %+v, %v", change, err)
	}
	snapshot := s.Snapshot()
	checkRequests(t, snapshot, []string{"R0", "R1", "R2"}, []Status{Cancelled, Reserved, Reserved})
	want := []Transfer{{From: "BETA", To: "SITE", Material: "A", Quantity: 2}}
	if !reflect.DeepEqual(snapshot.Requests[1].Transfers, want) || len(snapshot.Requests[2].Transfers) != 0 {
		t.Fatalf("newly reserved requests should use the global minimum: %+v", snapshot.Requests)
	}
}

func TestGlobalPriorityAppliesBeforeWarehouseLocality(t *testing.T) {
	s := loadTest(t, `{
	  "warehouses": {"W1": {"A": 2}, "W2": {"A": 1}},
	  "requests": [
	    {"id": "R3", "priority": 2, "warehouse": "W2", "items": {"A": 1}},
	    {"id": "R2", "priority": 1, "warehouse": "W1", "items": {"A": 1}},
	    {"id": "R1", "priority": 1, "warehouse": "W1", "items": {"A": 2}}
	  ]
	}`)
	snapshot := s.Snapshot()
	checkRequests(t, snapshot, []string{"R1", "R2", "R3"}, []Status{Reserved, Reserved, Waiting})
	want := []Transfer{{From: "W2", To: "W1", Material: "A", Quantity: 1}}
	if len(snapshot.Requests[0].Transfers) != 0 || !reflect.DeepEqual(snapshot.Requests[1].Transfers, want) ||
		!reflect.DeepEqual(snapshot.Requests[2].Deficit, Quantities{"A": 1}) || snapshot.FreeStock["A"] != 0 {
		t.Fatalf("unexpected allocation for the two-warehouse example: %+v", snapshot)
	}
}

func TestInvalidInput(t *testing.T) {
	for name, raw := range map[string]string{
		"missing stock":                       `{"requests":[]}`,
		"trailing JSON":                       `{"stock":{},"requests":[]} {}`,
		"negative stock":                      `{"stock":{"X":-1},"requests":[]}`,
		"fraction":                            `{"stock":{"X":0.5},"requests":[]}`,
		"null":                                `{"stock":{"X":null},"requests":[]}`,
		"unknown material":                    `{"stock":{},"requests":[{"id":"R1","priority":1,"items":{"X":1}}]}`,
		"zero request":                        `{"stock":{"X":1},"requests":[{"id":"R1","priority":1,"items":{"X":0}}]}`,
		"priority":                            `{"stock":{"X":1},"requests":[{"id":"R1","priority":4,"items":{"X":1}}]}`,
		"duplicate ID":                        `{"stock":{"X":1},"requests":[{"id":"R1","priority":1,"items":{"X":1}},{"id":"R1","priority":2,"items":{"X":1}}]}`,
		"both stock formats":                  `{"stock":{"X":1},"warehouses":{"HOME":{"X":1}},"requests":[]}`,
		"empty warehouses":                    `{"warehouses":{},"requests":[]}`,
		"null warehouse":                      `{"warehouses":{"HOME":null},"requests":[]}`,
		"quantity overflow across warehouses": `{"warehouses":{"HOME":{"X":9007199254740991},"OTHER":{"X":1}},"requests":[]}`,
		"unknown warehouse":                   `{"warehouses":{"HOME":{"X":1}},"requests":[{"id":"R1","priority":1,"warehouse":"OTHER","items":{"X":1}}]}`,
		"missing warehouse":                   `{"warehouses":{"HOME":{"X":1}},"requests":[{"id":"R1","priority":1,"items":{"X":1}}]}`,
	} {
		t.Run(name, func(t *testing.T) {
			if _, err := Load([]byte(raw)); err == nil {
				t.Fatal("invalid input was accepted")
			}
		})
	}
}

func TestImportErrorMessages(t *testing.T) {
	tests := []struct {
		name string
		data string
		want string
	}{
		{"invalid encoding", "\xff", "кодировке UTF-8"},
		{"root array", `[]`, "На верхнем уровне файла должен быть JSON-объект"},
		{"root null", `null`, "На верхнем уровне файла должен быть JSON-объект"},
		{"missing requests", `{"stock":{}}`, "Добавьте поле «requests» с массивом заявок"},
		{"requests type", `{"stock":{},"requests":{}}`, "тип поля «requests» — массив"},
		{"request type", `{"stock":{},"requests":[false]}`, "Каждая заявка в массиве «requests» должна быть JSON-объектом"},
		{"stock type", `{"stock":[],"requests":[]}`, "тип поля «stock» — JSON-объект"},
		{"warehouse stock type", `{"warehouses":{"MAIN":[]},"requests":[]}`, "каждому коду склада соответствует объект с остатками"},
		{"items type", `{"stock":{},"requests":[{"id":"R1","items":[]}]}`, "тип поля «requests.items» — JSON-объект"},
		{"priority type", `{"stock":{},"requests":[{"id":"R1","priority":"1"}]}`, "тип поля «requests.priority» — целое число"},
		{"unknown field", `{"stock":{},"requests":[],"total":1}`, "Неизвестное поле «total»"},
		{"quantity type", `{"stock":{"CORD":"1"},"requests":[]}`, `Количество материала "CORD" должно быть целым числом`},
		{"quantity overflow", `{"stock":{"CORD":10000000000000000000},"requests":[]}`, `Количество материала "CORD" выходит за допустимый диапазон`},
		{"invalid stock", `{"stock":{"CORD":-1},"requests":[]}`, `Остаток материала "CORD" должен быть неотрицательным. Указано -1`},
		{"stock formats", `{"stock":{},"warehouses":{},"requests":[]}`, "одновременно указаны «stock» и «warehouses»"},
		{"unknown warehouse", `{"warehouses":{"MAIN":{"CORD":1}},"requests":[{"id":"R1","priority":1,"items":{"CORD":1},"warehouse":"OTHER"}]}`, `склад "OTHER", которого нет в «warehouses»`},
	}
	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			_, err := Load([]byte(test.data))
			if err == nil || !strings.Contains(err.Error(), test.want) {
				t.Fatalf("got %v, want a message containing %q", err, test.want)
			}
		})
	}
}

func TestImportErrorLocation(t *testing.T) {
	tests := []struct {
		name string
		data string
		want *ImportLocation
	}{
		{"negative stock", "{\n  \"stock\": {\n    \"CORD\": -1\n  },\n  \"requests\": []\n}", &ImportLocation{Path: "$.stock.CORD", Line: 3, Column: 13}},
		{"duplicate ID", "{\n  \"stock\": {\"CORD\":2}, \"requests\": [\n    {\"id\":\"R1\",\"priority\":1,\"items\":{\"CORD\":1}},\n    {\"id\":\"R1\",\"priority\":1,\"items\":{\"CORD\":1}}\n  ]\n}", &ImportLocation{Path: "$.requests[1].id", Line: 4, Column: 11}},
		{"priority type", "{\n \"stock\":{\"CORD\":1}, \"requests\":[\n {\"id\":\"R1\", \"priority\": \"1\", \"items\":{\"CORD\":1}}]}", &ImportLocation{Path: "$.requests[0].priority", Line: 3, Column: 26}},
		{"wrong warehouse type", "{\"warehouses\":{\n  \"MAIN\":[]}, \"requests\":[]}", &ImportLocation{Path: "$.warehouses.MAIN", Line: 2, Column: 10}},
		{"unknown key, not material", "{\n  \"stock\":{\"extra\":0}, \"requests\":[\n    {\"id\":\"R1\",\"extra\":1}]\n}", &ImportLocation{Path: "$.requests[0].extra", Line: 3, Column: 16}},
		{"quantity type in request", "{\n  \"stock\":{\"CORD\":1}, \"requests\":[\n    {\"id\":\"R1\",\"priority\":1,\"items\":{\n      \"CORD\":null}}]\n}", &ImportLocation{Path: "$.requests[0].items.CORD", Line: 4, Column: 14}},
		{"missing requests", "{\n  \"stock\":{}\n}", &ImportLocation{Path: "$.requests", Line: 1, Column: 1, Parent: true}},
		{"missing warehouse", "{\n  \"warehouses\":{\"MAIN\":{\"CORD\":1}},\"requests\":[\n    {\"id\":\"R1\",\"priority\":1,\"items\":{\"CORD\":1}}]\n}", &ImportLocation{Path: "$.requests[0].warehouse", Line: 3, Column: 5, Parent: true}},
		{"syntax", "{\n  \"stock\":{\"X\":1,},\n  \"requests\":[]\n}", &ImportLocation{Line: 2, Column: 18}},
		{"extra JSON", "{\"stock\":{},\"requests\":[]}\n  {}", &ImportLocation{Line: 2, Column: 3}},
		{"BOM, CRLF and Unicode", "\xef\xbb\xbf{\r\n  \"stock\": {\"ШНУР\": -1},\r\n  \"requests\": []\r\n}", &ImportLocation{Path: `$.stock["ШНУР"]`, Line: 2, Column: 21}},
		{"duplicate map key", "{\n  \"stock\":{\"CORD\":1,\n    \"CORD\":-1},\n  \"requests\":[]\n}", &ImportLocation{Path: "$.stock.CORD", Line: 3, Column: 12}},
		{"whole file encoding", "\xff", nil},
	}
	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			_, err := Load([]byte(test.data))
			if err == nil {
				t.Fatal("invalid import was accepted")
			}
			if got := ImportErrorLocation(err); !reflect.DeepEqual(got, test.want) {
				t.Fatalf("got %+v, want %+v (%s)", got, test.want, err)
			}
		})
	}
}

func loadTest(t *testing.T, data string) *Session {
	t.Helper()
	session, err := Load([]byte(data))
	if err != nil {
		t.Fatal(err)
	}
	return session
}

func checkRequests(t *testing.T, snapshot Snapshot, ids []string, statuses []Status) {
	t.Helper()
	if len(snapshot.Requests) != len(ids) {
		t.Fatalf("got %d requests, want %d", len(snapshot.Requests), len(ids))
	}
	for i, request := range snapshot.Requests {
		if request.ID != ids[i] || request.Status != statuses[i] {
			t.Fatalf("request %d = %s/%s, want %s/%s", i, request.ID, request.Status, ids[i], statuses[i])
		}
	}
}

func TestAmbiguousJSON(t *testing.T) {
	for _, raw := range []string{
		`{"stock":{"X":-1,"X":3},"requests":[]}`,
		`{"stock":{},"requests":[],"REQUESTS":[]}`,
		`{"warehouses":{"A":{"X":1},"\u0041":{}},"requests":[]}`,
		`{"warehouses":{"A":{"X":1,"X":3}},"requests":[]}`,
		`{"stock":{"A":10},"requests":[{"id":"R1","ID":"R2","priority":1,"items":{"A":1}}]}`,
		`{"stock":{"A":10},"requests":[{"id":"R1","priority":1,"items":{"A":4,"\u0041":1}}]}`,
		`{"stock":null,"warehouses":{"A":{}},"requests":[]}`,
		`{"stock":{"\ud800":1},"requests":[]}`,
		`{"stock":{"X":1},"requests":[{"id":"\udfff","priority":1,"items":{"X":1}}]}`,
	} {
		_, err := Load([]byte(raw))
		if err == nil || ImportErrorLocation(err) == nil {
			t.Errorf("expected rejection with a location, got %v for %s", err, raw)
		}
	}
	s := loadTest(t, `{"Stock":{"X":1,"x":2,"\uD83D\uDE0A":3,"\\ud800":4},"REQUESTS":[]}`)
	if got := s.Export().FreeStock; !reflect.DeepEqual(got, Quantities{"X": 1, "x": 2, "😊": 3, `\ud800`: 4}) {
		t.Fatalf("material codes changed: %v", got)
	}
}

func TestExportKeepsPriorityQueueAndExactQuantities(t *testing.T) {
	s := loadTest(t, `{"stock":{"A":9007199254740991},"requests":[
		{"id":"R10","priority":1,"items":{"A":9007199254740991}},
		{"id":"R2","priority":2,"items":{"A":2}},
		{"id":"R02","priority":2,"items":{"A":1}}
	]}`)
	want := Quantities{"A": 1}
	result := s.Export()
	if result.Requests[0].ID != "R02" || result.Requests[1].ID != "R2" || result.Requests[2].ID != "R10" || !reflect.DeepEqual(result.Requests[0].Deficit, want) {
		t.Fatalf("unexpected export: %+v", result)
	}
	result.FreeStock["A"] = 99
	result.Requests[0].Deficit["A"] = 99
	checkRequests(t, s.Snapshot(), []string{"R10", "R02", "R2"}, []Status{Reserved, Waiting, Waiting})
	if s.Export().FreeStock["A"] != 0 || !reflect.DeepEqual(s.Export().Requests[0].Deficit, want) {
		t.Fatal("export shared mutable data with the live session")
	}
	if _, err := s.Cancel("R10"); err != nil || s.Export().FreeStock["A"] != maxQuantity-3 {
		t.Fatalf("unexpected quantities after cancellation: %v, %v", s.Export(), err)
	}
}

func TestRequestEditor(t *testing.T) {
	s := loadTest(t, `{"stock":{"X":1},"requests":[{"id":"R2","priority":2,"items":{"X":1}}]}`)
	r := Request{ID: "R1", Priority: 1, Items: Quantities{"X": 1}}
	if err := s.EditRequest(RequestEdit{Action: "create", Request: &r}); err != nil {
		t.Fatal(err)
	}
	checkRequests(t, s.Snapshot(), []string{"R1", "R2"}, []Status{Waiting, Reserved})
	if s.EditRequest(RequestEdit{Action: "update", ID: "R2", Request: &r}) == nil {
		t.Fatal("duplicate accepted")
	}
	if err := s.EditRequest(RequestEdit{Action: "delete", ID: "R2"}); err != nil {
		t.Fatal(err)
	}
	checkRequests(t, s.Snapshot(), []string{"R1"}, []Status{Reserved})
	r.Items["X"] = 2
	if err := s.EditRequest(RequestEdit{Action: "update", ID: "R1", Request: &r}); err != nil {
		t.Fatal(err)
	}
	if s.Export().Requests[0].Deficit["X"] != 1 {
		t.Fatal("incorrect shortage")
	}
}
