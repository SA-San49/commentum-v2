package translate

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"log"
	"net/http"
	"net/url"
	"regexp"
	"strconv"
	"strings"
	"time"
)

type Result struct {
	TranslatedContent string
	OriginalLanguage  string
	LanguageName      string
	IsAlreadyEnglish  bool
}

var langNames = map[string]string{
	"af": "Afrikaans", "sq": "Albanian", "am": "Amharic", "ar": "Arabic",
	"hy": "Armenian", "az": "Azerbaijani", "eu": "Basque", "be": "Belarusian",
	"bn": "Bengali", "bs": "Bosnian", "bg": "Bulgarian", "ca": "Catalan",
	"zh": "Chinese", "zh-cn": "Chinese (Simplified)", "zh-tw": "Chinese (Traditional)",
	"hr": "Croatian", "cs": "Czech", "da": "Danish", "nl": "Dutch", "en": "English",
	"et": "Estonian", "tl": "Filipino", "fi": "Finnish", "fr": "French",
	"ka": "Georgian", "de": "German", "el": "Greek", "gu": "Gujarati",
	"he": "Hebrew", "iw": "Hebrew", "hi": "Hindi", "hu": "Hungarian",
	"id": "Indonesian", "it": "Italian", "ja": "Japanese", "kn": "Kannada",
	"kk": "Kazakh", "ko": "Korean", "lt": "Lithuanian", "lv": "Latvian",
	"ms": "Malay", "ml": "Malayalam", "mr": "Marathi", "ne": "Nepali",
	"no": "Norwegian", "fa": "Persian", "pl": "Polish", "pt": "Portuguese",
	"pa": "Punjabi", "ro": "Romanian", "ru": "Russian", "sr": "Serbian",
	"sk": "Slovak", "sl": "Slovenian", "es": "Spanish", "sw": "Swahili",
	"sv": "Swedish", "ta": "Tamil", "te": "Telugu", "th": "Thai",
	"tr": "Turkish", "uk": "Ukrainian", "ur": "Urdu", "uz": "Uzbek",
	"vi": "Vietnamese",
}

func LanguageName(code string) string {
	if code == "" {
		return ""
	}
	if name, ok := langNames[strings.ToLower(code)]; ok {
		return name
	}
	return strings.ToUpper(code)
}

type mdToken struct {
	id       int
	marker   string
	verbatim string
	isWrap   bool
}

var (
	reSpoiler    = regexp.MustCompile(`(?s)\|\|(.+?)\|\|`)
	reCode       = regexp.MustCompile("`([^`]+)`")
	reBoldItalic = regexp.MustCompile(`\*\*\*(.+?)\*\*\*`)
	reBoldUnder  = regexp.MustCompile(`___(.+?)___`)
	reBold       = regexp.MustCompile(`\*\*(.+?)\*\*`)
	reUnderBold  = regexp.MustCompile(`__(.+?)__`)
	reItalic     = regexp.MustCompile(`\*([^*\n]+?)\*`)
	reStrike     = regexp.MustCompile(`~~(.+?)~~`)
	reURL        = regexp.MustCompile(`https?://[^\s<>)\]]+`)
	reMention    = regexp.MustCompile(`@\w{1,32}`)
	reBlockquote = regexp.MustCompile(`(?m)^>\s`)
	rePlaceholder = regexp.MustCompile(`\{\{([BEV])(\d+)\}\}`)
)

type Translator struct {
	client *http.Client
}

func New() *Translator {
	return &Translator{
		client: &http.Client{Timeout: 10 * time.Second},
	}
}

func (t *Translator) Translate(ctx context.Context, text, targetLang string) Result {
	if strings.TrimSpace(text) == "" {
		return Result{}
	}
	if targetLang == "" {
		targetLang = "en"
	}

	markedText, tokens := extractMarkdown(text)
	endpoint := fmt.Sprintf(
		"https://translate.googleapis.com/translate_a/single?client=gtx&sl=auto&tl=%s&dt=t&q=%s",
		url.QueryEscape(targetLang),
		url.QueryEscape(markedText),
	)

	req, err := http.NewRequestWithContext(ctx, http.MethodGet, endpoint, nil)
	if err != nil {
		log.Printf("translate: build request failed: %v", err)
		return Result{}
	}
	resp, err := t.client.Do(req)
	if err != nil {
		log.Printf("translate: upstream request failed: %v", err)
		return Result{}
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		io.Copy(io.Discard, resp.Body)
		log.Printf("translate: upstream returned HTTP %d", resp.StatusCode)
		return Result{}
	}

	var raw []any
	if err := json.NewDecoder(resp.Body).Decode(&raw); err != nil || len(raw) == 0 {
		log.Printf("translate: could not parse upstream response: %v", err)
		return Result{}
	}

	var detected string
	if len(raw) > 2 {
		if s, ok := raw[2].(string); ok {
			detected = s
		}
	}

	var sb strings.Builder
	if segments, ok := raw[0].([]any); ok {
		for _, seg := range segments {
			if arr, ok := seg.([]any); ok && len(arr) > 0 {
				if part, ok := arr[0].(string); ok {
					sb.WriteString(part)
				}
			}
		}
	}

	translated := strings.TrimSpace(sb.String())
	if translated == "" {
		log.Printf("translate: upstream returned empty translation (detected=%q)", detected)
		return Result{
			OriginalLanguage: detected,
			LanguageName:     LanguageName(detected),
		}
	}

	if (targetLang == "en" && detected == "en") || strings.EqualFold(translated, strings.TrimSpace(markedText)) {
		return Result{
			OriginalLanguage: detected,
			LanguageName:     LanguageName(detected),
			IsAlreadyEnglish: detected == "en",
		}
	}

	return Result{
		TranslatedContent: restoreMarkdown(translated, tokens),
		OriginalLanguage:  detected,
		LanguageName:      LanguageName(detected),
	}
}

func extractMarkdown(text string) (string, map[int]mdToken) {
	tokens := make(map[int]mdToken)
	nextID := 0
	out := text

	wrap := func(re *regexp.Regexp, marker string) {
		out = re.ReplaceAllStringFunc(out, func(m string) string {
			sub := re.FindStringSubmatch(m)
			if len(sub) < 2 {
				return m
			}
			id := nextID
			nextID++
			tokens[id] = mdToken{id: id, marker: marker, isWrap: true}
			return fmt.Sprintf("{{B%d}}%s{{E%d}}", id, sub[1], id)
		})
	}

	verbatim := func(re *regexp.Regexp) {
		out = re.ReplaceAllStringFunc(out, func(m string) string {
			id := nextID
			nextID++
			tokens[id] = mdToken{id: id, verbatim: m}
			return fmt.Sprintf("{{V%d}}", id)
		})
	}

	wrap(reSpoiler, "||")
	wrap(reCode, "`")
	wrap(reBoldItalic, "***")
	wrap(reBoldUnder, "___")
	wrap(reBold, "**")
	wrap(reUnderBold, "__")
	wrap(reItalic, "*")
	wrap(reStrike, "~~")
	verbatim(reURL)
	verbatim(reMention)
	verbatim(reBlockquote)

	return out, tokens
}

func restoreMarkdown(text string, tokens map[int]mdToken) string {
	return rePlaceholder.ReplaceAllStringFunc(text, func(m string) string {
		sub := rePlaceholder.FindStringSubmatch(m)
		if len(sub) < 3 {
			return m
		}
		id, err := strconv.Atoi(sub[2])
		if err != nil {
			return ""
		}
		tok, ok := tokens[id]
		if !ok {
			return ""
		}
		if tok.isWrap {
			return tok.marker
		}
		return tok.verbatim
	})
}
