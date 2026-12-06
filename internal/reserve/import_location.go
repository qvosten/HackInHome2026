package reserve

import (
	"bytes"
	"encoding/json"
	"errors"
	"reflect"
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
	find     func(sourceValue) bool
	useKey   bool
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

// Resolve locations only for rejected imports. Successful imports use the
// normal decoder without a second pass over the source.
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
	} else if problem.path != nil || problem.find != nil {
		path := problem.path
		closest := -1
		decoder := json.NewDecoder(bytes.NewReader(raw))
		decoder.UseNumber()
		walkSource(decoder, raw, nil, -1, func(value sourceValue) bool {
			if problem.find != nil && problem.find(value) {
				path = value.path
				offset = value.offset
				if problem.useKey && value.keyOffset >= 0 {
					offset = value.keyOffset
				}
				return true
			}
			depth := len(value.path)
			if problem.path != nil && pathPrefix(value.path, problem.path) {
				closest, offset = depth, value.offset
				path = problem.path
				if depth == len(problem.path) {
					path = slices.Clone(value.path)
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

func (value sourceValue) matchesType(field string, kind reflect.Kind) bool {
	path := value.path
	switch field {
	case "requests":
		if kind == reflect.Struct {
			return len(path) == 2 && path.in("requests") &&
				value.token != nil && value.token != json.Delim('{')
		}
	case "warehouses":
		return len(path) <= 2 && path.in("warehouses") &&
			value.token != nil && value.token != json.Delim('{')
	}

	if name, ok := strings.CutPrefix(field, "requests."); ok {
		if len(path) != 3 || !pathPrefix(path, sourcePath{"requests", path[1], name}) {
			return false
		}
	} else if len(path) != 1 || !pathPrefix(path, sourcePath{field}) {
		return false
	}
	if value.token == nil {
		return false
	}
	switch kind {
	case reflect.String:
		_, ok := value.token.(string)
		return !ok
	case reflect.Int, reflect.Int64:
		return !integerToken(value.token, strconv.IntSize)
	case reflect.Slice:
		return value.token != json.Delim('[')
	case reflect.Map:
		return value.token != json.Delim('{')
	}
	return false
}

func integerToken(token json.Token, bits int) bool {
	number, ok := token.(json.Number)
	if !ok {
		return false
	}
	_, err := strconv.ParseInt(string(number), 10, bits)
	return err == nil
}

func (value sourceValue) matchesUnknownField(name string) bool {
	path := value.path
	if len(path) == 1 && path[0] == name {
		return !foldedMember(name, "stock", "warehouses", "requests")
	}
	return len(path) == 3 && path[2] == name && path.in("requests") &&
		!foldedMember(name, "id", "priority", "items", "warehouse")
}

func foldedMember(value string, choices ...string) bool {
	for _, choice := range choices {
		if strings.EqualFold(value, choice) {
			return true
		}
	}
	return false
}

func (value sourceValue) matchesQuantity(code string) bool {
	path := value.path
	if len(path) < 2 || path[len(path)-1] != code || integerToken(value.token, 64) {
		return false
	}
	switch len(path) {
	case 2:
		return pathPrefix(path, sourcePath{"stock", code})
	case 3:
		return pathPrefix(path, sourcePath{"warehouses", path[1], code})
	case 4:
		return pathPrefix(path, sourcePath{"requests", path[1], "items", code})
	}
	return false
}
