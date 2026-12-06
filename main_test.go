//go:build !js

package main

import (
	"bytes"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"reflect"
	"strings"
	"testing"

	"example.com/material-reserve/internal/reserve"
)

func TestDemoWorkflow(t *testing.T) {
	handler := (&application{}).routes()
	call := func(method, path string, body []byte, code int) *httptest.ResponseRecorder {
		t.Helper()
		response := httptest.NewRecorder()
		handler.ServeHTTP(response, httptest.NewRequest(method, path, bytes.NewReader(body)))
		if response.Code != code {
			t.Fatalf("%s %s: got %d, want %d\n%s", method, path, response.Code, code, response.Body)
		}
		return response
	}
	call(http.MethodGet, "/", nil, http.StatusOK)
	call(http.MethodGet, "/app.js", nil, http.StatusOK)
	call(http.MethodGet, "/api/export", nil, http.StatusConflict)

	data, err := os.ReadFile("demo.json")
	if err != nil {
		t.Fatal(err)
	}
	call(http.MethodPost, "/api/import", data, http.StatusOK)
	before := call(http.MethodGet, "/api/export", nil, http.StatusOK)
	checkExport(t, before, "testdata/export/expected_before_cancel.json")

	failed := call(http.MethodPost, "/api/import", []byte(`{"stock":{"CORD":-1},"requests":[]}`), http.StatusBadRequest)
	var problem struct {
		Error    string
		Location *reserve.ImportLocation
	}
	if err := json.Unmarshal(failed.Body.Bytes(), &problem); err != nil {
		t.Fatal(err)
	}
	if want := (&reserve.ImportLocation{Path: "$.stock.CORD", Line: 1, Column: 18}); !reflect.DeepEqual(problem.Location, want) ||
		problem.Error == "" {
		t.Fatalf("unexpected import error response: %s", failed.Body)
	}
	preserved := call(http.MethodGet, "/api/export", nil, http.StatusOK)
	if !bytes.Equal(before.Body.Bytes(), preserved.Body.Bytes()) {
		t.Fatal("failed import changed the working dataset")
	}

	response := call(http.MethodPost, "/api/cancel", []byte(`{"id":"R101"}`), http.StatusOK)
	var cancelled struct {
		Change reserve.Cancellation `json:"change"`
	}
	if err := json.Unmarshal(response.Body.Bytes(), &cancelled); err != nil {
		t.Fatal(err)
	}
	if want := (reserve.Cancellation{ID: "R101", NewlyReserved: []string{"R102"}}); !reflect.DeepEqual(cancelled.Change, want) {
		t.Fatalf("got %+v, want %+v", cancelled.Change, want)
	}
	call(http.MethodPost, "/api/cancel", []byte(`{"id":"R101"}`), http.StatusConflict)
	after := call(http.MethodGet, "/api/export", nil, http.StatusOK)
	checkExport(t, after, "testdata/export/expected_after_cancel_R101.json")

	call(http.MethodPost, "/api/demo", nil, http.StatusOK)
	again := call(http.MethodGet, "/api/export", nil, http.StatusOK)
	if !bytes.Equal(before.Body.Bytes(), again.Body.Bytes()) {
		t.Fatal("repeated allocation produced different results")
	}
}

func checkExport(t *testing.T, response *httptest.ResponseRecorder, fixture string) {
	t.Helper()
	if response.Header().Get("Content-Disposition") != `attachment; filename="reserve-result.json"` {
		t.Fatal("missing export download header")
	}
	raw, err := os.ReadFile(fixture)
	if err != nil {
		t.Fatal(err)
	}
	// Decode the whole JSON to keep field names, extra fields and array order.
	var got, want any
	if err := json.Unmarshal(raw, &want); err != nil {
		t.Fatal(err)
	}
	if err := json.Unmarshal(response.Body.Bytes(), &got); err != nil {
		t.Fatal(err)
	}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("export = %+v, want %+v", got, want)
	}
}

func TestStateReturnsSourceNameAfterReload(t *testing.T) {
	handler := (&application{}).routes()
	name := "Заявки + склад.json"
	upload := func(filename, data string, status int) {
		t.Helper()
		request := httptest.NewRequest(http.MethodPost, "/api/import", bytes.NewBufferString(data))
		request.Header.Set("X-Source-Name", url.PathEscape(filename))
		response := httptest.NewRecorder()
		handler.ServeHTTP(response, request)
		if response.Code != status {
			t.Fatalf("import status = %d, want %d", response.Code, status)
		}
	}
	upload(name, `{"stock":{"CORD":1},"requests":[{"id":"R1","priority":1,"items":{"CORD":1}}]}`, http.StatusOK)
	upload("Ошибочный.json", `{"stock":{"CORD":-1},"requests":[]}`, http.StatusBadRequest)

	response := httptest.NewRecorder()
	handler.ServeHTTP(response, httptest.NewRequest(http.MethodPost, "/api/cancel", bytes.NewBufferString(`{"id":"R1"}`)))
	if response.Code != http.StatusOK {
		t.Fatalf("cancel status = %d", response.Code)
	}

	response = httptest.NewRecorder()
	handler.ServeHTTP(response, httptest.NewRequest(http.MethodGet, "/api/state", nil))
	var restored struct {
		reserve.Snapshot
		SourceName string `json:"source_name"`
	}
	if err := json.Unmarshal(response.Body.Bytes(), &restored); err != nil {
		t.Fatal(err)
	}
	if restored.SourceName != name || len(restored.Requests) != 1 || restored.Requests[0].Status != reserve.Cancelled {
		t.Fatalf("unexpected restored state: %+v", restored)
	}
}

func TestWarehouseDemoWorkflow(t *testing.T) {
	handler := (&application{}).routes()
	call := func(method, path, body string) *httptest.ResponseRecorder {
		t.Helper()
		response := httptest.NewRecorder()
		handler.ServeHTTP(response, httptest.NewRequest(method, path, bytes.NewBufferString(body)))
		if response.Code != http.StatusOK {
			t.Fatalf("%s %s: %d %s", method, path, response.Code, response.Body)
		}
		return response
	}
	readExport := func() reserve.Export {
		t.Helper()
		var result reserve.Export
		if err := json.Unmarshal(call(http.MethodGet, "/api/export", "").Body.Bytes(), &result); err != nil {
			t.Fatal(err)
		}
		return result
	}
	transfer := func(from, to, material string, quantity int64) reserve.Transfer {
		return reserve.Transfer{From: from, To: to, Material: material, Quantity: quantity}
	}

	call(http.MethodPost, "/api/demo-warehouses", "")
	before := readExport()
	if before.Requests[2].Status != reserve.Reserved || len(before.Requests[2].Transfers) != 0 {
		t.Fatalf("R103 should use only its own stock: %+v", before.Requests[2])
	}
	wantR101 := []reserve.Transfer{transfer("NORTH", "MAIN", "CORD", 2), transfer("NORTH", "MAIN", "ONT", 3)}
	if !reflect.DeepEqual(before.Requests[0].Transfers, wantR101) {
		t.Fatalf("initial R101 transfers = %+v", before.Requests[0].Transfers)
	}
	if before.Requests[1].Status != reserve.Waiting ||
		!reflect.DeepEqual(before.Requests[1].Deficit, reserve.Quantities{"CORD": 2, "ONT": 2}) {
		t.Fatalf("initial R102 = %+v", before.Requests[1])
	}
	wantR104 := []reserve.Transfer{transfer("MAIN", "SOUTH", "ADAPTER", 1)}
	if !reflect.DeepEqual(before.Requests[3].Transfers, wantR104) {
		t.Fatalf("R104 should use its own adapter before the transfer: %+v", before.Requests[3].Transfers)
	}

	call(http.MethodPost, "/api/cancel", `{"id":"R101"}`)
	after := readExport()
	if after.Requests[0].Status != reserve.Cancelled || len(after.Requests[0].Transfers) != 0 {
		t.Fatalf("cancelled R101 = %+v", after.Requests[0])
	}
	wantR102 := []reserve.Transfer{
		transfer("NORTH", "MAIN", "ADAPTER", 1),
		transfer("NORTH", "MAIN", "CORD", 3), transfer("SOUTH", "MAIN", "CORD", 1),
		transfer("NORTH", "MAIN", "ONT", 3), transfer("SOUTH", "MAIN", "ONT", 1),
	}
	if after.Requests[1].Status != reserve.Reserved || !reflect.DeepEqual(after.Requests[1].Transfers, wantR102) {
		t.Fatalf("reallocated R102 = %+v", after.Requests[1])
	}
	if !reflect.DeepEqual(before.Requests[3], after.Requests[3]) {
		t.Fatalf("R104 changed: before %+v, after %+v", before.Requests[3], after.Requests[3])
	}
	wantStock := reserve.Quantities{"ADAPTER": 0, "CORD": 0, "ONT": 1}
	if !reflect.DeepEqual(after.FreeStock, wantStock) || !reflect.DeepEqual(after.Warehouses["SOUTH"], wantStock) {
		t.Fatalf("final free stock = %+v; warehouses = %+v", after.FreeStock, after.Warehouses)
	}
}
func TestSharedSession(t *testing.T) {
	h := localOnly((&application{}).routes())
	call := func(path, revision, body string, status int) *httptest.ResponseRecorder {
		t.Helper()
		method := http.MethodPost
		if path == "state" || path == "export" {
			method = http.MethodGet
		}
		r := httptest.NewRequest(method, "http://127.0.0.1:8080/api/"+path, strings.NewReader(body))
		r.Header.Set(revisionHeader, revision)
		r.Header.Set("Origin", "http://127.0.0.1:8080")
		w := httptest.NewRecorder()
		h.ServeHTTP(w, r)
		if w.Code != status {
			t.Fatalf("%s: got %d, want %d, %s", path, w.Code, status, w.Body)
		}
		if status != 200 && w.Header().Get("Content-Disposition") != "" {
			t.Fatal("error returned as downloadable JSON")
		}
		return w
	}
	old := call("demo", "", "", 200).Header().Get(revisionHeader)
	// Both tabs used the same ID. The second tab replaced the whole dataset.
	next := call("demo", old, "", 200).Header().Get(revisionHeader)
	if old == "" || next == "" || old == next {
		t.Fatal("import did not update revision")
	}
	call("cancel", old, `{"id":"R101"}`, 409)
	call("stock", old, `[{"code":"ONT","quantity":null}]`, 409)
	call("import", old, `{"stock":{},"requests":[]}`, 409)
	call("export", old, "", 409)
	for _, body := range []string{
		`[]`, `[{"code":"ONT"}]`, `[{"code":"ONT","quantity":3,"quantity":null}]`,
		`[{"code":"ONT","quantity":null},{"code":"ONT","quantity":10}]`,
		`[{"code":"ONT","quantity":8},{"code":"CORD","quantity":-1}]`,
		`[{"code":"ONT","warehouse":"missing","quantity":0}]`,
		`[{"code":"ONT","quantity":9007199254740992}]`,
	} {
		call("stock", next, body, 400)
	}
	call("cancel", next, `{"id":"R101","ID":"R103"}`, 400)
	call("import", next, `{"stock":{"X":-1,"X":3},"requests":[]}`, 400)
	call("import", next, strings.Repeat(" ", maxImportBytes+1), 413)
	checkExport(t, call("export", next, "", 200), "testdata/export/expected_before_cancel.json")
	current := call("cancel", next, `{"id":"R101"}`, 200).Header().Get(revisionHeader)
	call("export", next, "", 409)
	checkExport(t, call("export", current, "", 200), "testdata/export/expected_after_cancel_R101.json")
	edited := call("stock", current, `[{"code":"CORD","quantity":null}]`, 200)
	call("export", current, "", 409)
	current = edited.Header().Get(revisionHeader)
	var result reserve.Export
	if err := json.Unmarshal(call("export", current, "", 200).Body.Bytes(), &result); err != nil {
		t.Fatal(err)
	}
	if _, ok := result.FreeStock["CORD"]; ok || result.Requests[0].Status != reserve.Cancelled || result.Requests[1].Deficit["CORD"] != 4 {
		t.Fatalf("unexpected result after removal: %+v", result)
	}
}

func TestRejectForeignOriginAndHost(t *testing.T) {
	h := localOnly((&application{}).routes())
	for _, test := range []struct{ host, origin string }{
		{"127.0.0.1:8080", "https://example.org"},
		{"localhost:8080", "http://localhost:8081"},
		{"127.0.0.1:8080", "null"},
		{"example.org", "http://example.org"},
	} {
		r := httptest.NewRequest("POST", "http://"+test.host+"/api/demo", nil)
		r.Header.Set("Origin", test.origin)
		w := httptest.NewRecorder()
		h.ServeHTTP(w, r)
		if w.Code != http.StatusForbidden {
			t.Fatalf("%s from %s: got %d", test.host, test.origin, w.Code)
		}
	}
}
func TestConcurrentCancellations(t *testing.T) {
	h := (&application{}).routes()
	call := func(method, path, body string) *httptest.ResponseRecorder {
		w := httptest.NewRecorder()
		h.ServeHTTP(w, httptest.NewRequest(method, "/api/"+path, strings.NewReader(body)))
		return w
	}
	call("POST", "demo", "")
	const count = 24
	results := make(chan int, count)
	for range count {
		go func() { results <- call("POST", "cancel", `{"id":"R101"}`).Code }()
	}
	success := 0
	for range count {
		switch status := <-results; status {
		case http.StatusOK:
			success++
		case http.StatusConflict:
		default:
			t.Errorf("unexpected status: %d", status)
		}
	}
	if success != 1 {
		t.Errorf("accepted %d cancellations, want exactly one", success)
	}
	checkExport(t, call("GET", "export", ""), "testdata/export/expected_after_cancel_R101.json")
}
