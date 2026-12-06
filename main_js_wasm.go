package main

import (
	_ "embed"
	"encoding/json"
	"errors"
	"syscall/js"

	"example.com/material-reserve/internal/reserve"
)

//go:embed demo.json
var demo []byte

//go:embed examples/demo-warehouses.json
var warehouseDemo []byte

const maxImportBytes = 8 << 20

type sessionChange struct {
	Request *reserve.RequestEdit `json:"request"`
	Stock   []reserve.StockEdit  `json:"stock"`
	Cancel  string               `json:"cancel"`
}

func main() {
	var session *reserve.Session
	handler := js.FuncOf(func(_ js.Value, args []js.Value) any {
		var data any
		var err error
		action := args[0].String()
		switch action {
		case "state":
			if session != nil {
				data = session.Snapshot()
			}
		case "demo", "demo-warehouses", "import", "restore":
			source, file := action, args[1]
			var cancelled []string
			var changes []sessionChange
			if action == "restore" {
				record := args[1]
				source, file = record.Get("source").String(), record.Get("file")
				ids := record.Get("cancelled")
				cancelled = make([]string, ids.Length())
				for index := range cancelled {
					cancelled[index] = ids.Index(index).String()
				}
				if err := json.Unmarshal([]byte(record.Get("changesJSON").String()), &changes); err != nil {
					return reply(nil, err)
				}
			}
			var next *reserve.Session
			next, err = loadSession(source, file, cancelled)
			if err == nil {
				for _, change := range changes {
					if change.Request != nil {
						err = next.EditRequest(*change.Request)
					} else if change.Cancel != "" {
						_, err = next.Cancel(change.Cancel)
					} else {
						err = next.EditStock(change.Stock)
					}
					if err != nil {
						break
					}
				}
			}
			if err == nil {
				session = next
				data = session.Snapshot()
			}
		case "cancel":
			if session == nil {
				return reply(nil, errors.New("Сначала загрузите набор."))
			}
			var change reserve.Cancellation
			change, err = session.Cancel(args[1].String())
			if err == nil {
				data = map[string]any{"state": session.Snapshot(), "change": change}
			}
		case "request":
			if session == nil {
				return reply(nil, errors.New("Сначала загрузите набор."))
			}
			var edits reserve.RequestEdit
			if err = reserve.DecodeCommand([]byte(args[1].String()), &edits); err == nil {
				err = session.EditRequest(edits)
			}
			if err == nil {
				data = session.Snapshot()
			}
		case "stock":
			if session == nil {
				return reply(nil, errors.New("Сначала загрузите набор."))
			}
			var edits []reserve.StockEdit
			if err = reserve.DecodeCommand([]byte(args[1].String()), &edits); err == nil {
				err = session.EditStock(edits)
			}
			if err == nil {
				data = session.Snapshot()
			}
		case "export":
			if session == nil {
				return reply(nil, errors.New("Сначала загрузите набор."))
			}
			data = session.Export()
		default:
			err = errors.New("Неизвестная команда.")
		}
		return reply(data, err)
	})
	js.Global().Set("reserveCall", handler)
	select {}
}

func loadSession(source string, file js.Value, cancelled []string) (*reserve.Session, error) {
	var raw []byte
	switch source {
	case "demo":
		raw = demo
	case "demo-warehouses":
		raw = warehouseDemo
	case "import":
		if !file.InstanceOf(js.Global().Get("Uint8Array")) {
			return nil, errors.New("Файл набора недоступен.")
		}
		size := file.Get("byteLength").Int()
		if size > maxImportBytes {
			return nil, errors.New("Размер файла превышает 8 МБ.")
		}
		raw = make([]byte, size)
		js.CopyBytesToGo(raw, file)
	default:
		return nil, errors.New("Неизвестный источник данных.")
	}

	session, err := reserve.Load(raw)
	if err != nil {
		return nil, err
	}
	// Replay before publishing the session so a failed restoration cannot
	// leave a partly restored dataset in memory.
	for _, id := range cancelled {
		if _, err := session.Cancel(id); err != nil {
			return nil, err
		}
	}
	return session, nil
}

func reply(data any, err error) string {
	response := struct {
		Data     any                     `json:"data"`
		Error    string                  `json:"error,omitempty"`
		Location *reserve.ImportLocation `json:"location,omitempty"`
	}{Data: data}
	if err != nil {
		response.Error = err.Error()
		response.Location = reserve.ImportErrorLocation(err)
	}
	payload, _ := json.Marshal(response)
	return string(payload)
}
