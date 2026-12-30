package main

import (
	"bytes"
	"encoding/json"
	"errors"
	"io"
	"math"
	"net/http"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"unicode/utf8"

	whatwg "github.com/nlnwa/whatwg-url/url"
)

type field struct {
	name  string
	value any
}

// wireObject keeps property order for the TypeScript gateway's persisted
// JSON.stringify fingerprints, including object values in extraBody.
type wireObject []field

func property(name string, value any) field { return field{name, value} }

func (o wireObject) get(name string) any {
	for _, field := range o {
		if field.name == name {
			return field.value
		}
	}
	return nil
}

func (o wireObject) has(name string) bool {
	for _, field := range o {
		if field.name == name {
			return true
		}
	}
	return false
}

func (o *wireObject) set(name string, value any) {
	for index := range *o {
		if (*o)[index].name == name {
			(*o)[index].value = value
			return
		}
	}
	*o = append(*o, property(name, value))
}

func (o wireObject) text(name string) string {
	value, _ := o.get(name).(string)
	return value
}

func (o wireObject) flag(name string) bool {
	value, _ := o.get(name).(bool)
	return value
}

func (o wireObject) object(name string) wireObject {
	value, _ := o.get(name).(wireObject)
	return value
}

func (o wireObject) number(name string) int64 {
	value, _ := safeInteger(o.get(name))
	return value
}

func (o wireObject) mapValue() map[string]any {
	result := make(map[string]any, len(o))
	for _, field := range o {
		result[field.name] = field.value
	}
	return result
}

func (o wireObject) MarshalJSON() ([]byte, error) {
	return appendWireJSON(nil, o)
}

func appendWireJSON(dst []byte, value any) ([]byte, error) {
	switch v := value.(type) {
	case wireObject:
		indexed := make([]field, 0)
		for _, item := range v {
			if _, ok := jsArrayIndex(item.name); ok {
				indexed = append(indexed, item)
			}
		}
		slices.SortFunc(indexed, func(a, b field) int {
			ai, _ := jsArrayIndex(a.name)
			bi, _ := jsArrayIndex(b.name)
			return int(ai) - int(bi)
		})
		dst = append(dst, '{')
		first := true
		appendField := func(item field) error {
			if !first {
				dst = append(dst, ',')
			}
			first = false
			dst = appendWireString(dst, item.name)
			var err error
			dst, err = appendWireJSON(append(dst, ':'), item.value)
			return err
		}
		for _, item := range indexed {
			if err := appendField(item); err != nil {
				return nil, err
			}
		}
		for _, item := range v {
			if _, index := jsArrayIndex(item.name); !index {
				if err := appendField(item); err != nil {
					return nil, err
				}
			}
		}
		return append(dst, '}'), nil
	case []any:
		dst = append(dst, '[')
		for index, item := range v {
			if index > 0 {
				dst = append(dst, ',')
			}
			var err error
			dst, err = appendWireJSON(dst, item)
			if err != nil {
				return nil, err
			}
		}
		return append(dst, ']'), nil
	case string:
		return appendWireString(dst, v), nil
	case json.Number:
		number, _ := v.Float64()
		if math.IsInf(number, 0) {
			return append(dst, "null"...), nil
		}
		if number == 0 {
			number = 0 // JSON.stringify encodes negative zero as zero.
		}
		encoded, err := json.Marshal(number)
		return append(dst, encoded...), err
	default:
		encoded, err := json.Marshal(v)
		return append(dst, encoded...), err
	}
}

func jsArrayIndex(name string) (uint64, bool) {
	if name == "" || len(name) > 10 || (len(name) > 1 && name[0] == '0') {
		return 0, false
	}
	index, err := strconv.ParseUint(name, 10, 32)
	return index, err == nil && index < math.MaxUint32 && strconv.FormatUint(index, 10) == name
}

func appendWireString(dst []byte, value string) []byte {
	const hex = "0123456789abcdef"
	dst = append(dst, '"')
	for _, char := range value {
		switch char {
		case '"', '\\':
			dst = append(dst, '\\', byte(char))
		case '\b':
			dst = append(dst, '\\', 'b')
		case '\f':
			dst = append(dst, '\\', 'f')
		case '\n':
			dst = append(dst, '\\', 'n')
		case '\r':
			dst = append(dst, '\\', 'r')
		case '\t':
			dst = append(dst, '\\', 't')
		default:
			if char < 0x20 {
				dst = append(dst, '\\', 'u', '0', '0', hex[char>>4], hex[char&0xf])
			} else {
				dst = utf8.AppendRune(dst, char)
			}
		}
	}
	return append(dst, '"')
}

func decodeWire(data []byte) (any, error) {
	decoder := json.NewDecoder(bytes.NewReader(data))
	decoder.UseNumber()
	value, err := readWireValue(decoder, 0)
	if err != nil {
		return nil, err
	}
	if _, err := decoder.Token(); err != io.EOF {
		return nil, errors.New("extra data after JSON value")
	}
	return value, nil
}

func readWireValue(decoder *json.Decoder, depth int) (any, error) {
	if depth > 128 {
		return nil, errors.New("JSON depth exceeded")
	}
	token, err := decoder.Token()
	if err != nil {
		return nil, err
	}
	switch token {
	case json.Delim('{'):
		result := wireObject{}
		indices := make(map[string]int)
		for decoder.More() {
			key, err := decoder.Token()
			if err != nil {
				return nil, err
			}
			value, err := readWireValue(decoder, depth+1)
			if err != nil {
				return nil, err
			}
			name := key.(string)
			if index, exists := indices[name]; exists {
				result[index].value = value
			} else {
				indices[name] = len(result)
				result = append(result, property(name, value))
			}
		}
		_, err := decoder.Token()
		return result, err
	case json.Delim('['):
		result := []any{}
		for decoder.More() {
			value, err := readWireValue(decoder, depth+1)
			if err != nil {
				return nil, err
			}
			result = append(result, value)
		}
		_, err := decoder.Token()
		return result, err
	default:
		return token, nil
	}
}

func readWireBody(w http.ResponseWriter, r *http.Request) (wireObject, apiResponse) {
	data, err := io.ReadAll(http.MaxBytesReader(w, r.Body, maxSendJSON))
	var exceeded *http.MaxBytesError
	if errors.As(err, &exceeded) {
		return nil, errorResult(http.StatusRequestEntityTooLarge, "PAYLOAD_TOO_LARGE", "Message JSON exceeds 128 KiB")
	}
	if err == nil {
		var value any
		if value, err = decodeWire(data); err == nil {
			object, _ := value.(wireObject)
			return object, apiResponse{}
		}
	}
	return nil, errorResult(http.StatusBadRequest, "INVALID_JSON", "Invalid JSON")
}

func safeInteger(value any) (int64, bool) {
	if typed, ok := value.(int); ok {
		return int64(typed), true
	}
	number, ok := value.(json.Number)
	if !ok {
		if typed, ok := value.(int64); ok {
			return typed, true
		}
		return 0, false
	}
	float, err := number.Float64()
	if err != nil || math.Trunc(float) != float || float > (1<<53)-1 || float < -(1<<53)+1 {
		return 0, false
	}
	return int64(float), true
}

var (
	fileIDPattern     = regexp.MustCompile("^[A-Za-z0-9_=-]+$")
	extraFieldPattern = regexp.MustCompile("^[a-zA-Z_][a-zA-Z0-9_]{0,63}$")
)

func normalizedHTTPS(raw string) string {
	parsed, err := whatwg.Parse(strings.TrimSpace(raw))
	if err != nil || parsed.Scheme() != "https" || parsed.Username() != "" || parsed.Password() != "" {
		return ""
	}
	return parsed.Href(false)
}

func normalizeMedia(source wireObject) wireObject {
	if id := strings.TrimSpace(source.text("mediaId")); mediaIDPattern.MatchString(id) {
		return wireObject{property("mediaId", id)}
	}
	if id := source.text("fileId"); len(id) <= 1024 && fileIDPattern.MatchString(id) {
		return wireObject{property("fileId", id)}
	}
	if url := normalizedHTTPS(source.text("url")); url != "" {
		return wireObject{property("url", url)}
	}
	return nil
}

func normalizeExtra(body wireObject) (wireObject, bool) {
	if !body.has("extraBody") {
		return nil, true
	}
	extra, ok := body.get("extraBody").(wireObject)
	if !ok {
		return nil, false
	}
	for _, field := range extra {
		if !extraFieldPattern.MatchString(field.name) || field.name == "__proto__" || field.name == "prototype" || field.name == "constructor" {
			return nil, false
		}
	}
	encoded, err := extra.MarshalJSON()
	return extra, err == nil && len(encoded) <= 32768
}

func textField(body wireObject, key string, allowEmpty bool, limit int) bool {
	if !body.has(key) {
		return allowEmpty
	}
	text, ok := body.get(key).(string)
	return ok && utf8.RuneCountInString(text) <= limit && (allowEmpty || strings.TrimSpace(text) != "")
}

func booleanField(body wireObject, key string) bool {
	_, ok := body.get(key).(bool)
	return ok || !body.has(key)
}

func oneOf(value string, variants ...string) bool { return slices.Contains(variants, value) }

func jsTrim(text string) string { return strings.TrimSpace(strings.Trim(text, "\ufeff")) }

func truncateUTF16(value string, size int) string {
	for index, char := range value {
		size--
		if char > 0xffff {
			size--
		}
		if size < 0 {
			return value[:index]
		}
	}
	return value
}

func normalizeMessage(body wireObject) wireObject {
	kind := body.text("type")
	message := wireObject{property("type", kind)}
	switch kind {
	case "typing":
		if body.has("durationSeconds") {
			duration, ok := safeInteger(body.get("durationSeconds"))
			if !ok || duration < 1 || duration > 60 {
				return nil
			}
			message.set("durationSeconds", duration)
		}
	case "poll":
		if !normalizeTelegramPoll(&message, body) {
			return nil
		}
	case "stream":
		index, ok := safeInteger(body.get("index"))
		text, format := body.text("text"), body.text("format")
		if !ok || index < 0 || index > 10000 || jsTrim(text) == "" || len(text) > 64*1024 ||
			(body.has("format") && !oneOf(format, "plain", "markdown")) || !booleanField(body, "final") {
			return nil
		}
		message.set("index", index)
		message.set("text", text)
		if format != "" {
			message.set("format", format)
		}
		if body.flag("final") {
			message.set("final", true)
		}
	case "card":
		if !textField(body, "title", false, 50) || !textField(body, "description", false, 200) {
			return nil
		}
		for _, name := range []string{"title", "description", "url", "imageUrl"} {
			value := body.text(name)
			if (name == "url" || name == "imageUrl") && (truncateUTF16(value, 1024) != value || normalizedHTTPS(value) == "") {
				return nil
			}
			message.set(name, value)
		}
	case "text":
		format := body.text("format")
		if jsTrim(body.text("text")) == "" || (body.has("format") && !oneOf(format, "plain", "markdown")) ||
			!booleanField(body, "isWakeup") || (body.has("verifyImageResources") && (format != "markdown" || !booleanField(body, "verifyImageResources"))) {
			return nil
		}
		extra, valid := normalizeExtra(body)
		if !valid {
			return nil
		}
		message.set("text", body.text("text"))
		if len(extra) != 0 {
			message.set("extraBody", extra)
		}
		if format == "markdown" {
			message.set("format", "markdown")
		}
		for _, flag := range []string{"verifyImageResources", "isWakeup"} {
			if body.flag(flag) {
				message.set(flag, true)
			}
		}
		if body.has("suggestPrompts") {
			items, ok := body.get("suggestPrompts").([]any)
			if !ok || len(items) == 0 || len(items) > 3 {
				return nil
			}
			prompts := make([]any, 0, len(items))
			for _, item := range items {
				text, _ := item.(string)
				text = jsTrim(text)
				if text == "" || utf8.RuneCountInString(text) > 20 {
					return nil
				}
				prompts = append(prompts, text)
			}
			message.set("suggestPrompts", prompts)
		}
	case "media":
		mediaType := body.text("mediaType")
		source, extra := normalizeMedia(body.object("media")), wireObject(nil)
		extra, valid := normalizeExtra(body)
		if source == nil || !valid || !oneOf(mediaType, "image", "video", "voice", "file", "audio", "animation", "sticker", "videoNote") {
			return nil
		}
		message.set("mediaType", mediaType)
		message.set("media", source)
		if text := body.text("text"); text != "" {
			message.set("text", text)
		}
		if text := body.text("fallbackText"); jsTrim(text) != "" {
			message.set("fallbackText", text)
		}
		if name := jsTrim(body.text("fileName")); name != "" {
			message.set("fileName", truncateUTF16(name, 120))
		}
		if len(extra) != 0 {
			message.set("extraBody", extra)
		}
	case "mediaGroup":
		media, ok := body.get("media").([]any)
		extra, valid := normalizeExtra(body)
		if !ok || len(media) < 2 || len(media) > 10 || !valid || !textField(body, "text", true, 1024) {
			return nil
		}
		group := make([]any, 0, len(media))
		var audio, files int
		for _, item := range media {
			member, _ := item.(wireObject)
			source, mediaType := normalizeMedia(member), member.text("mediaType")
			if source == nil || (member.has("mediaType") && !oneOf(mediaType, "image", "video", "audio", "file")) ||
				!textField(member, "text", true, 1024) {
				return nil
			}
			if mediaType == "audio" {
				audio++
			}
			if mediaType == "file" {
				files++
			}
			if mediaType != "" {
				source.set("mediaType", mediaType)
			}
			if caption := member.text("text"); caption != "" {
				source.set("text", caption)
			}
			group = append(group, source)
		}
		if (audio != 0 && audio != len(group)) || (files != 0 && files != len(group)) {
			return nil
		}
		message.set("media", group)
		if text := body.text("text"); text != "" {
			message.set("text", text)
		}
		if len(extra) != 0 {
			message.set("extraBody", extra)
		}
	default:
		return nil
	}
	return message
}
