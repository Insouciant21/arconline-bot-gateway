package main

import (
	"bytes"
	"html"
	"net/url"
	"strconv"
	"strings"

	"github.com/yuin/goldmark"
	"github.com/yuin/goldmark/extension"
	markup "golang.org/x/net/html"
)

const telegramTextLimit = 4096

var telegramMarkdown = goldmark.New(goldmark.WithExtensions(extension.Strikethrough))

type telegramTag struct{ open, close string }

type telegramTextParts struct {
	parts   []string
	text    strings.Builder
	tags    []telegramTag
	length  int
	visible bool
}

func (p *telegramTextParts) push(tag telegramTag) {
	p.tags = append(p.tags, tag)
	p.text.WriteString(tag.open)
}

func (p *telegramTextParts) pop() {
	i := len(p.tags) - 1
	p.text.WriteString(p.tags[i].close)
	p.tags = p.tags[:i]
}

func (p *telegramTextParts) finish() {
	if p.visible {
		for i := len(p.tags) - 1; i >= 0; i-- {
			p.text.WriteString(p.tags[i].close)
		}
		p.parts = append(p.parts, strings.TrimSpace(p.text.String()))
	}
	p.text.Reset()
	p.length, p.visible = 0, false
}

func (p *telegramTextParts) write(text string) {
	for text != "" {
		part := truncateUTF16(text, telegramTextLimit-p.length)
		p.text.WriteString(html.EscapeString(part))
		p.visible = p.visible || strings.TrimSpace(part) != ""
		for _, r := range part {
			p.length++
			if r > 0xffff {
				p.length++
			}
		}
		text = text[len(part):]
		if text != "" {
			p.finish()
			for _, tag := range p.tags {
				p.text.WriteString(tag.open)
			}
		}
	}
}

func telegramAttr(token markup.Token, key string) string {
	for _, attr := range token.Attr {
		if attr.Key == key {
			return attr.Val
		}
	}
	return ""
}

func telegramMarkdownParts(source string) []string {
	var rendered bytes.Buffer
	_ = telegramMarkdown.Convert([]byte(source), &rendered) // Rendering to bytes.Buffer cannot fail.
	var out telegramTextParts
	var lists []int
	quotes := 0
	tokens := markup.NewTokenizer(&rendered)
	for kind := tokens.Next(); kind != markup.ErrorToken; kind = tokens.Next() {
		token := tokens.Token()
		tag := token.Data
		switch kind {
		case markup.TextToken:
			out.write(token.Data)
		case markup.StartTagToken, markup.SelfClosingTagToken:
			switch tag {
			case "strong", "em", "del", "pre", "code", "h1", "h2", "h3", "h4", "h5", "h6":
				if tag == "pre" && quotes > 0 || tag == "code" && len(out.tags) > 0 && out.tags[len(out.tags)-1].open != "<pre>" {
					out.push(telegramTag{})
					continue
				}
				name := firstText(map[string]string{"strong": "b", "em": "i", "del": "s", "pre": "pre", "code": "code"}[tag], "b")
				out.push(telegramTag{"<" + name + ">", "</" + name + ">"})
			case "a":
				href := telegramAttr(token, "href")
				link, err := url.Parse(href)
				if quotes == 0 && err == nil && oneOf(link.Scheme, "https", "http") && link.Hostname() != "" && link.User == nil {
					out.push(telegramTag{`<a href="` + html.EscapeString(href) + `">`, "</a>"})
				} else {
					out.push(telegramTag{})
				}
			case "blockquote":
				quotes++
				if quotes == 1 {
					out.push(telegramTag{"<blockquote>", "</blockquote>"})
				}
			case "ol", "ul":
				start := -1
				if tag == "ol" {
					start = 1
					if value, err := strconv.Atoi(telegramAttr(token, "start")); err == nil {
						start = value
					}
				}
				lists = append(lists, start)
			case "li":
				if prefix := lists[len(lists)-1]; prefix >= 0 {
					out.write(strconv.Itoa(prefix) + ". ")
					lists[len(lists)-1]++
				} else {
					out.write("• ")
				}
			case "br":
				out.write("\n")
			case "hr":
				out.write("────────")
			case "img":
				out.write(telegramAttr(token, "alt"))
			}
		case markup.EndTagToken:
			switch tag {
			case "strong", "em", "del", "pre", "code", "a", "h1", "h2", "h3", "h4", "h5", "h6":
				out.pop()
			case "blockquote":
				quotes--
				if quotes == 0 {
					out.pop()
				}
			case "ol", "ul":
				lists = lists[:len(lists)-1]
			}
		}
	}
	out.finish()
	if len(out.parts) == 0 {
		out.write(source)
		out.finish()
	}
	return out.parts
}

func planTelegramText(message wireObject) []string {
	extra := message.object("extraBody")
	if message.text("type") != "text" || message.text("format") != "markdown" || extra.has("parse_mode") || extra.has("entities") {
		return nil
	}
	return telegramMarkdownParts(message.text("text"))
}
