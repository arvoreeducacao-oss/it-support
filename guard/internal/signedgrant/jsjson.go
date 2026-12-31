package signedgrant

import (
	"bytes"
	"encoding/json"
	"fmt"
	"math"
	"strconv"
	"strings"
	"unicode/utf16"
)

func jsLength(value string) int {
	return len(utf16.Encode([]rune(value)))
}

func jsString(value string) string {
	var out strings.Builder
	out.WriteByte('"')
	for _, r := range value {
		switch r {
		case '"':
			out.WriteString(`\"`)
		case '\\':
			out.WriteString(`\\`)
		case '\b':
			out.WriteString(`\b`)
		case '\f':
			out.WriteString(`\f`)
		case '\n':
			out.WriteString(`\n`)
		case '\r':
			out.WriteString(`\r`)
		case '\t':
			out.WriteString(`\t`)
		default:
			if r < 0x20 {
				fmt.Fprintf(&out, `\u%04x`, r)
			} else {
				out.WriteRune(r)
			}
		}
	}
	out.WriteByte('"')
	return out.String()
}

func jsNumber(number json.Number) (string, bool) {
	value, err := strconv.ParseFloat(string(number), 64)
	if err != nil && !math.IsInf(value, 0) {
		return "", false
	}
	if math.IsInf(value, 0) {
		return "null", true
	}
	if value == 0 {
		return "0", true
	}
	magnitude := math.Abs(value)
	if magnitude >= 1e-6 && magnitude < 1e21 {
		return strconv.FormatFloat(value, 'f', -1, 64), true
	}
	text := strconv.FormatFloat(value, 'e', -1, 64)
	mantissa, exponent, _ := strings.Cut(text, "e")
	sign := exponent[:1]
	digits := strings.TrimLeft(exponent[1:], "0")
	return mantissa + "e" + sign + digits, true
}

func jsScalar(value any) (string, bool) {
	switch typed := value.(type) {
	case nil:
		return "null", true
	case bool:
		return strconv.FormatBool(typed), true
	case string:
		return jsString(typed), true
	case json.Number:
		return jsNumber(typed)
	default:
		return "", false
	}
}

func safeInteger(value any) (int64, bool) {
	number, ok := value.(json.Number)
	if !ok {
		return 0, false
	}
	parsed, err := strconv.ParseFloat(string(number), 64)
	if err != nil || parsed != math.Trunc(parsed) || math.Abs(parsed) > 1<<53-1 {
		return 0, false
	}
	return int64(parsed), true
}

func decodeLoose(data []byte) (any, error) {
	if !json.Valid(data) {
		return nil, fmt.Errorf("not JSON")
	}
	decoder := json.NewDecoder(bytes.NewReader(data))
	decoder.UseNumber()
	var value any
	err := decoder.Decode(&value)
	return value, err
}
