//go:build !js

package main

import (
	"embed"
	"encoding/json"
	"errors"
	"io"
	"io/fs"
	"log"
	"net/http"
	"net/url"
	"path"
	"sync"
	"time"

	"example.com/material-reserve/internal/reserve"
)

//go:embed web demo.json examples/demo-warehouses.json
var assets embed.FS

const maxImportBytes = 8 << 20

type application struct {
	mu         sync.Mutex
	session    *reserve.Session
	sourceName string
}

func (app *application) routes() http.Handler {
	web, err := fs.Sub(assets, "web")
	if err != nil {
		panic(err)
	}
	mux := http.NewServeMux()
	mux.Handle("GET /", http.FileServer(http.FS(web)))
	mux.HandleFunc("GET /api/state", app.state)
	mux.HandleFunc("POST /api/import", app.importFile)
	mux.HandleFunc("POST /api/demo", app.loadDemo)
	mux.HandleFunc("POST /api/demo-warehouses", app.loadDemo)
	mux.HandleFunc("POST /api/cancel", app.cancel)
	mux.HandleFunc("POST /api/stock", app.editStock)
	mux.HandleFunc("GET /api/export", app.export)
	return mux
}

func main() {
	app := &application{}
	server := &http.Server{
		Addr:              "127.0.0.1:8080",
		Handler:           app.routes(),
		ReadHeaderTimeout: 5 * time.Second,
		ReadTimeout:       15 * time.Second,
		WriteTimeout:      15 * time.Second,
	}
	log.Printf("Откройте http://%s", server.Addr)
	log.Fatal(server.ListenAndServe())
}

func (app *application) state(w http.ResponseWriter, _ *http.Request) {
	app.mu.Lock()
	defer app.mu.Unlock()
	if app.session == nil {
		writeJSON(w, http.StatusOK, nil)
		return
	}
	writeJSON(w, http.StatusOK, struct {
		reserve.Snapshot
		SourceName string `json:"source_name,omitempty"`
	}{Snapshot: app.session.Snapshot(), SourceName: app.sourceName})
}

func (app *application) importFile(w http.ResponseWriter, r *http.Request) {
	data, err := io.ReadAll(http.MaxBytesReader(w, r.Body, maxImportBytes))
	if err != nil {
		var overflow *http.MaxBytesError
		if errors.As(err, &overflow) {
			writeError(w, http.StatusRequestEntityTooLarge, "Размер файла превышает 8 МБ.")
			return
		}
		writeError(w, http.StatusBadRequest, "Не удалось прочитать файл.")
		return
	}
	app.replace(w, data, sourceName(r, ""))
}

func (app *application) loadDemo(w http.ResponseWriter, r *http.Request) {
	fixture := "demo.json"
	if r.URL.Path == "/api/demo-warehouses" {
		fixture = "examples/demo-warehouses.json"
	}
	data, err := assets.ReadFile(fixture)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "Демонстрационный набор недоступен.")
		return
	}
	app.replace(w, data, sourceName(r, path.Base(fixture)))
}

func sourceName(request *http.Request, fallback string) string {
	name, err := url.PathUnescape(request.Header.Get("X-Source-Name"))
	if err != nil || name == "" {
		return fallback
	}
	return name
}

func (app *application) replace(w http.ResponseWriter, data []byte, name string) {
	next, err := reserve.Load(data)
	if err != nil {
		writeJSON(w, http.StatusBadRequest, struct {
			Error    string                  `json:"error"`
			Location *reserve.ImportLocation `json:"location,omitempty"`
		}{Error: err.Error(), Location: reserve.ImportErrorLocation(err)})
		return
	}
	app.mu.Lock()
	defer app.mu.Unlock()
	app.session = next
	app.sourceName = name
	writeJSON(w, http.StatusOK, app.session.Snapshot())
}

func (app *application) cancel(w http.ResponseWriter, r *http.Request) {
	var command struct {
		ID string `json:"id"`
	}
	decoder := json.NewDecoder(http.MaxBytesReader(w, r.Body, maxImportBytes))
	if err := decoder.Decode(&command); err != nil || command.ID == "" {
		writeError(w, http.StatusBadRequest, "Укажите номер заявки.")
		return
	}
	if err := decoder.Decode(new(json.RawMessage)); err != io.EOF {
		writeError(w, http.StatusBadRequest, "Ожидается один JSON-объект.")
		return
	}
	app.mu.Lock()
	defer app.mu.Unlock()
	if app.session == nil {
		writeError(w, http.StatusConflict, "Сначала загрузите набор.")
		return
	}
	result, err := app.session.Cancel(command.ID)
	switch {
	case errors.Is(err, reserve.ErrUnknownRequest):
		writeError(w, http.StatusNotFound, err.Error())
	case err != nil:
		writeError(w, http.StatusConflict, err.Error())
	default:
		writeJSON(w, http.StatusOK, struct {
			State  reserve.Snapshot     `json:"state"`
			Change reserve.Cancellation `json:"change"`
		}{app.session.Snapshot(), result})
	}
}

func (app *application) editStock(w http.ResponseWriter, r *http.Request) {
	var edits []reserve.StockEdit
	decoder := json.NewDecoder(http.MaxBytesReader(w, r.Body, maxImportBytes))
	decoder.DisallowUnknownFields()
	if err := decoder.Decode(&edits); err != nil || len(edits) == 0 {
		writeError(w, http.StatusBadRequest, "Укажите изменения остатков.")
		return
	}
	if err := decoder.Decode(new(json.RawMessage)); err != io.EOF {
		writeError(w, http.StatusBadRequest, "Ожидается один список изменений.")
		return
	}
	app.mu.Lock()
	defer app.mu.Unlock()
	if app.session == nil {
		writeError(w, http.StatusConflict, "Сначала загрузите набор.")
		return
	}
	if err := app.session.EditStock(edits); err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, app.session.Snapshot())
}

func (app *application) export(w http.ResponseWriter, _ *http.Request) {
	app.mu.Lock()
	defer app.mu.Unlock()
	if app.session == nil {
		writeError(w, http.StatusConflict, "Сначала загрузите набор.")
		return
	}
	w.Header().Set("Content-Disposition", `attachment; filename="reserve-result.json"`)
	writeJSON(w, http.StatusOK, app.session.Export())
}

func writeError(w http.ResponseWriter, status int, message string) {
	writeJSON(w, status, map[string]string{"error": message})
}

func writeJSON(w http.ResponseWriter, status int, payload any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(status)
	encoder := json.NewEncoder(w)
	encoder.SetIndent("", "  ")
	if err := encoder.Encode(payload); err != nil {
		log.Printf("Ошибка отправки JSON: %v", err)
	}
}
