//go:build !js

package main

import (
	"embed"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"io/fs"
	"log"
	"net"
	"net/http"
	"net/url"
	"path"
	"strings"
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
	revision   uint64
}

// A restart must not make an old browser tab current again.
var serverStart = time.Now().UnixNano()

const revisionHeader = "X-Reserve-Revision"

// Called under mu. Browser clients send the revision of the screen that
// triggered the operation. Keep the API usable without a token for scripts.
func (app *application) current(w http.ResponseWriter, r *http.Request) bool {
	token := fmt.Sprintf("%x-%x", serverStart, app.revision)
	w.Header().Set(revisionHeader, token)
	if expected := r.Header.Get(revisionHeader); expected != "" && expected != token {
		writeError(w, http.StatusConflict, "Данные изменились в другой вкладке или сервер перезапущен. Обновите страницу и проверьте набор.")
		return false
	}
	return true
}

func (app *application) changed(w http.ResponseWriter) {
	app.revision++
	w.Header().Set(revisionHeader, fmt.Sprintf("%x-%x", serverStart, app.revision))
}

// Do not let other websites send commands to the loopback service.
func localOnly(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		host, _, err := net.SplitHostPort(r.Host)
		if err != nil {
			host = r.Host
		}
		origin := r.Header.Get("Origin")
		if (host != "127.0.0.1" && !strings.EqualFold(host, "localhost")) ||
			(origin != "" && !strings.EqualFold(origin, "http://"+r.Host)) ||
			r.Header.Get("Sec-Fetch-Site") == "cross-site" && r.Method == http.MethodPost {
			writeError(w, http.StatusForbidden, "Откройте приложение на локальном адресе сервера.")
			return
		}
		next.ServeHTTP(w, r)
	})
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
	mux.HandleFunc("POST /api/request", app.editRequest)
	return mux
}

func main() {
	port := flag.Int("port", 8080, "локальный порт HTTP")
	flag.Parse()
	if *port < 1 || *port > 65535 {
		log.Fatal("Выберите порт от 1 до 65535.")
	}
	app := &application{}
	server := &http.Server{
		Addr:              fmt.Sprintf("127.0.0.1:%d", *port),
		Handler:           localOnly(app.routes()),
		ReadHeaderTimeout: 5 * time.Second,
		ReadTimeout:       15 * time.Second,
		WriteTimeout:      15 * time.Second,
	}
	log.Printf("Откройте http://%s", server.Addr)
	log.Fatal(server.ListenAndServe())
}

func (app *application) state(w http.ResponseWriter, r *http.Request) {
	app.mu.Lock()
	defer app.mu.Unlock()
	if !app.current(w, r) {
		return
	}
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
	app.replace(w, r, data, sourceName(r, ""))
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
	app.replace(w, r, data, sourceName(r, path.Base(fixture)))
}

func sourceName(request *http.Request, fallback string) string {
	name, err := url.PathUnescape(request.Header.Get("X-Source-Name"))
	if err != nil || name == "" {
		return fallback
	}
	return name
}

func (app *application) replace(w http.ResponseWriter, r *http.Request, data []byte, name string) {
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
	if !app.current(w, r) {
		return
	}
	app.session = next
	app.sourceName = name
	app.changed(w)
	writeJSON(w, http.StatusOK, app.session.Snapshot())
}

func readCommand(w http.ResponseWriter, r *http.Request, target any) bool {
	raw, err := io.ReadAll(http.MaxBytesReader(w, r.Body, maxImportBytes))
	if err != nil || reserve.DecodeCommand(raw, target) != nil {
		writeError(w, http.StatusBadRequest, "Проверьте формат команды и значения полей.")
		return false
	}
	return true
}

func (app *application) cancel(w http.ResponseWriter, r *http.Request) {
	var command struct {
		ID string `json:"id"`
	}
	if !readCommand(w, r, &command) {
		return
	}
	if command.ID == "" {
		writeError(w, http.StatusBadRequest, "Укажите номер заявки.")
		return
	}
	app.mu.Lock()
	defer app.mu.Unlock()
	if !app.current(w, r) {
		return
	}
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
		app.changed(w)
		writeJSON(w, http.StatusOK, struct {
			State  reserve.Snapshot     `json:"state"`
			Change reserve.Cancellation `json:"change"`
		}{app.session.Snapshot(), result})
	}
}

func (app *application) editStock(w http.ResponseWriter, r *http.Request) {
	var edits []reserve.StockEdit
	if !readCommand(w, r, &edits) {
		return
	}
	app.mu.Lock()
	defer app.mu.Unlock()
	if !app.current(w, r) {
		return
	}
	if app.session == nil {
		writeError(w, http.StatusConflict, "Сначала загрузите набор.")
		return
	}
	if err := app.session.EditStock(edits); err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	app.changed(w)
	writeJSON(w, http.StatusOK, app.session.Snapshot())
}

func (app *application) export(w http.ResponseWriter, r *http.Request) {
	app.mu.Lock()
	defer app.mu.Unlock()
	if !app.current(w, r) {
		return
	}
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

func (app *application) editRequest(w http.ResponseWriter, r *http.Request) {
	var edits reserve.RequestEdit
	if !readCommand(w, r, &edits) {
		return
	}
	app.mu.Lock()
	defer app.mu.Unlock()
	if !app.current(w, r) {
		return
	}
	if app.session == nil {
		writeError(w, http.StatusConflict, "Сначала загрузите набор.")
		return
	}
	if err := app.session.EditRequest(edits); err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	app.changed(w)
	writeJSON(w, http.StatusOK, app.session.Snapshot())
}
