package reserve

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"slices"
	"strconv"
	"strings"
	"unicode/utf8"
)

// ImportLocation points into the original JSON. Parent marks the nearest
// containing value when a required field is absent.
type ImportLocation struct {
	Path   string `json:"path,omitempty"`
	Line   int    `json:"line,omitempty"`
	Column int    `json:"column,omitempty"`
	Parent bool   `json:"parent,omitempty"`
}

type sourcePath []any

type importProblem struct {
	error
	path     sourcePath
	offset   *int
	location *ImportLocation
}

func (problem *importProblem) Unwrap() error { return problem.error }

func atPath(err error, path ...any) error {
	return &importProblem{error: err, path: sourcePath(path)}
}

func atOffset(err error, offset int) error {
	return &importProblem{error: err, offset: &offset}
}

// ImportErrorLocation reports a source position when the import can locate one.
func ImportErrorLocation(err error) *ImportLocation {
	var problem *importProblem
	if errors.As(err, &problem) {
		return problem.location
	}
	return nil
}

// Resolve locations of validation errors against the original text.
func locateImportError(raw []byte, err error) error {
	var problem *importProblem
	if !errors.As(err, &problem) {
		return err
	}
	raw = bytes.TrimPrefix(raw, []byte{0xef, 0xbb, 0xbf})
	location := &ImportLocation{}
	offset := -1
	if problem.offset != nil {
		offset = *problem.offset
		location.Path = formatSourcePath(problem.path)
	} else if problem.path != nil {
		path := problem.path
		closest := -1
		decoder := json.NewDecoder(bytes.NewReader(raw))
		decoder.UseNumber()
		walkSource(decoder, raw, nil, -1, func(value sourceValue) bool {
			depth := len(value.path)
			if pathPrefix(value.path, problem.path) {
				closest, offset = depth, value.offset
				path = problem.path
				if depth == len(problem.path) {
					path = slices.Clone(value.path)
					return true
				}
			}
			return false
		})
		location.Path = formatSourcePath(path)
		location.Parent = closest >= 0 && closest < len(problem.path)
	}
	if offset >= 0 {
		location.Line, location.Column = sourcePosition(raw, min(offset, len(raw)))
	}
	if location.Line > 0 || location.Path != "" {
		problem.location = location
	}
	return err
}

type sourceValue struct {
	path      sourcePath
	token     json.Token
	offset    int
	keyOffset int
}

func walkSource(decoder *json.Decoder, raw []byte, path sourcePath, keyOffset int, visit func(sourceValue) bool) bool {
	offset := tokenStart(raw, int(decoder.InputOffset()))
	token, err := decoder.Token()
	if err != nil {
		return false
	}
	if visit(sourceValue{path: path, token: token, offset: offset, keyOffset: keyOffset}) {
		return true
	}
	switch token {
	case json.Delim('{'):
		for decoder.More() {
			keyStart := tokenStart(raw, int(decoder.InputOffset()))
			key, err := decoder.Token()
			if err != nil {
				return false
			}
			if walkSource(decoder, raw, append(path, key), keyStart, visit) {
				return true
			}
		}
		_, _ = decoder.Token()
	case json.Delim('['):
		for index := 0; decoder.More(); index++ {
			if walkSource(decoder, raw, append(path, index), -1, visit) {
				return true
			}
		}
		_, _ = decoder.Token()
	}
	return false
}

func tokenStart(raw []byte, offset int) int {
	for offset < len(raw) && strings.IndexByte(" \t\r\n,:", raw[offset]) >= 0 {
		offset++
	}
	return offset
}

func pathPrefix(actual, expected sourcePath) bool {
	if len(actual) > len(expected) {
		return false
	}
	for index, segment := range actual {
		if segment == expected[index] {
			continue
		}
		// JSON field names on structs ignore case. Material and warehouse
		// codes are map keys and must match exactly.
		key, keyOK := segment.(string)
		want, wantOK := expected[index].(string)
		structField := index == 0 || index == 2 && actual.in("requests")
		if !structField || !keyOK || !wantOK || !strings.EqualFold(key, want) {
			return false
		}
	}
	return true
}

func (path sourcePath) in(field string) bool {
	if len(path) == 0 {
		return false
	}
	root, ok := path[0].(string)
	return ok && strings.EqualFold(root, field)
}

func isPathIdentifier(value string) bool {
	for index := range len(value) {
		character := value[index]
		if character == '_' || character == '$' || character >= 'A' && character <= 'Z' ||
			character >= 'a' && character <= 'z' || index > 0 && character >= '0' && character <= '9' {
			continue
		}
		return false
	}
	return value != ""
}

func formatSourcePath(path sourcePath) string {
	if path == nil {
		return ""
	}
	var result strings.Builder
	result.WriteByte('$')
	for _, part := range path {
		switch part := part.(type) {
		case int:
			result.WriteString("[" + strconv.Itoa(part) + "]")
		case string:
			if isPathIdentifier(part) {
				result.WriteString("." + part)
			} else {
				key, _ := json.Marshal(part)
				result.WriteString("[" + string(key) + "]")
			}
		}
	}
	return result.String()
}

func sourcePosition(raw []byte, offset int) (line, column int) {
	line, start := 1, 0
	for index, character := range raw[:offset] {
		if character == '\r' || character == '\n' && (index == 0 || raw[index-1] != '\r') {
			line++
		}
		if character == '\r' || character == '\n' {
			start = index + 1
		}
	}
	return line, utf8.RuneCount(raw[start:offset]) + 1
}

// Inspect tokens independently of json.UnmarshalTypeError.Field, whose format
// and treatment of nested values differ across Go versions. raw is valid JSON.
func checkJSON(raw []byte, dataset bool) error {
	if offset := unpairedSurrogate(raw); offset >= 0 {
		return atOffset(errors.New("В JSON обнаружен неполный символ Unicode. Исправьте строку, чтобы сохранить точное значение кода."), offset)
	}
	decoder := json.NewDecoder(bytes.NewReader(raw))
	decoder.UseNumber()
	// The deepest allowed object is requests[i].items. Keep only the
	// current object's keys at each depth, not a second copy of the input.
	var seen [4]map[string]bool
	var problem error
	walkSource(decoder, raw, nil, -1, func(v sourceValue) bool {
		fail := func(message string, offset int) bool {
			problem = &importProblem{error: errors.New(message), path: slices.Clone(v.path), offset: &offset}
			return true
		}
		d := len(v.path)
		if d > len(seen) {
			return fail("Слишком глубокая вложенность JSON.", v.offset)
		}
		if v.keyOffset >= 0 {
			key := v.path[d-1].(string)
			// Only struct field names ignore case. X and x are distinct codes.
			name := key
			if (!dataset && d <= 2) || d == 1 || d == 3 && v.path.in("requests") {
				name = strings.ToLower(strings.ToUpper(key))
			}
			if seen[d-1][name] {
				return fail(fmt.Sprintf("Поле %q повторяется в одном объекте. Оставьте одно значение.", key), v.offset)
			}
			seen[d-1][name] = true
			if dataset && (d == 2 && v.path.in("stock") || d == 3 && v.path.in("warehouses")) && len(seen[d-1]) > maxMaterials {
				return fail(fmt.Sprintf("Допустимо до %d разных материалов.", maxMaterials), v.offset)
			}
			if dataset && d == 4 && len(seen[d-1]) > maxItems {
				return fail(fmt.Sprintf("Допустимо до %d позиций в «items».", maxItems), v.offset)
			}
		}
		if dataset {
			message, offset := v.checkType()
			if message != "" {
				return fail(message, offset)
			}
		}
		if v.token == json.Delim('{') && d < len(seen) {
			seen[d] = make(map[string]bool)
		}
		return false
	})
	return problem
}

func (v sourceValue) checkType() (string, int) {
	d := len(v.path)
	isObject := v.token == json.Delim('{')
	switch {
	case d == 0:
		if !isObject {
			return "На верхнем уровне файла должен быть JSON-объект.", v.offset
		}
	case d == 1 && v.path.in("stock"):
		if !isObject {
			return "Ожидаемый тип поля «stock» — JSON-объект.", v.offset
		}
	case d <= 2 && v.path.in("warehouses"):
		if !isObject {
			return "В «warehouses» укажите объект, где каждому коду склада соответствует объект с остатками.", v.offset
		}
	case d == 1 && v.path.in("requests"):
		if v.token != json.Delim('[') {
			return "Ожидаемый тип поля «requests» — массив.", v.offset
		}
	case d == 2 && v.path.in("requests"):
		if !isObject {
			return "Каждая заявка в массиве «requests» должна быть JSON-объектом.", v.offset
		}
		if v.path[1].(int) >= maxRequests {
			return fmt.Sprintf("Допустимо до %d заявок.", maxRequests), v.offset
		}
	case d == 1 || d == 3 && v.path.in("requests"):
		name := v.path[d-1].(string)
		switch {
		case d == 3 && strings.EqualFold(name, "items"):
			if !isObject {
				return "Ожидаемый тип поля «requests.items» — JSON-объект.", v.offset
			}
		case d == 3 && strings.EqualFold(name, "priority"):
			number, ok := v.token.(json.Number)
			if _, err := strconv.ParseInt(string(number), 10, strconv.IntSize); !ok || err != nil {
				return "Ожидаемый тип поля «requests.priority» — целое число.", v.offset
			}
		case d == 3 && (strings.EqualFold(name, "id") || strings.EqualFold(name, "warehouse")):
			if _, ok := v.token.(string); !ok {
				return fmt.Sprintf("Ожидаемый тип поля «requests.%s» — строка.", name), v.offset
			}
		default:
			return fmt.Sprintf("Неизвестное поле «%s». Проверьте его название или удалите поле.", name), v.keyOffset
		}
	default: // A material quantity in stock, warehouses[name] or requests[i].items.
		number, ok := v.token.(json.Number)
		if _, err := number.Int64(); !ok || err != nil {
			code := v.path[d-1]
			if errors.Is(err, strconv.ErrRange) {
				return fmt.Sprintf("Количество материала %q выходит за допустимый диапазон.", code), v.offset
			}
			return fmt.Sprintf("Количество материала %q должно быть целым числом.", code), v.offset
		}
	}
	return "", 0
}

// encoding/json silently replaces lone UTF-16 escapes with U+FFFD.
// In a code or ID that would change the export. raw has passed json.Valid.
func unpairedSurrogate(raw []byte) int {
	escaped := func(i int) uint64 {
		if i+6 > len(raw) || raw[i] != '\\' || raw[i+1] != 'u' {
			return 0
		}
		n, _ := strconv.ParseUint(string(raw[i+2:i+6]), 16, 16)
		return n
	}
	for i := 0; i < len(raw); i++ {
		if raw[i] != '\\' {
			continue
		}
		n := escaped(i)
		switch {
		case n >= 0xdc00 && n <= 0xdfff:
			return i
		case n >= 0xd800 && n <= 0xdbff:
			if low := escaped(i + 6); low < 0xdc00 || low > 0xdfff {
				return i
			}
			i += 11
		default:
			i++ // Skip escaped backslashes too.
		}
	}
	return -1
}
