# Источники логотипов разделов инструкций

Логотипы скачаны 9 октября 2026 года; логотип Spotify добавлен 13 октября 2026 года. Разделы одного сервиса используют один и тот же оригинальный знак. Логотип FaceApp сохранён среди локальных файлов, а общий раздел подписок на iPhone использует логотип Apple.

Файлы хранятся локально рядом с этим документом. Форма и пропорции исходных знаков сохранены. Прозрачные поля обрезаны по viewBox; из составных логотипов выделен оригинальный знак без надписи или цветной подложки. Синий цвет задаётся CSS-маской при отображении в существующей голубой плашке сайта.

| Бренд | Файл | Источник | Ссылка |
| --- | --- | --- | --- |
| Apple | [apple.svg](apple.svg) | Official Apple homepage global navigation logo | [Скачать / открыть](https://www.apple.com/) |
| Canva | [canva.svg](canva.svg) | Official Canva Developers logo download package | [Скачать / открыть](https://www.canva.dev/assets/connect/Canva-logos.zip) |
| CapCut | [capcut.svg](capcut.svg) | Official CapCut website header SVG | [Скачать / открыть](https://www.capcut.com/) |
| ChatGPT / OpenAI Blossom | [chatgpt.svg](chatgpt.svg) | Official OpenAI brand asset pack | [Скачать / открыть](https://cdn.openai.com/brand/openai-logos.zip) |
| Claude | [claude.svg](claude.svg) | Official Claude website, inline header logo | [Скачать / открыть](https://www.claude.com/) |
| Duolingo | [duolingo.svg](duolingo.svg) | Simple Icons monochrome Duolingo app logo | [Скачать / открыть](https://raw.githubusercontent.com/simple-icons/simple-icons/develop/icons/duolingo.svg) |
| FaceApp | [faceapp.svg](faceapp.svg) | Official FaceApp mobile header logo SVG | [Скачать / открыть](https://www.faceapp.com/_astro/header-logo-mobile.Bk36Z-kL.svg) |
| Gamma | [gamma.svg](gamma.svg) | Official Gamma public brand book, One Color / Black download | [Скачать / открыть](https://drive.google.com/uc?export=download&id=1sPsSZr0X-lo0fmzYVBwAU3EWgiBJgEU0) |
| Gemini | [gemini.svg](gemini.svg) | Official Google CDN, current Gemini website asset | [Скачать / открыть](https://www.gstatic.com/lamda/images/gemini_sparkle_aurora_33f86dc0c0257da337c63.svg) |
| Google | [google.svg](google.svg) | Official Google product logo CDN | [Скачать / открыть](https://fonts.gstatic.com/s/i/productlogos/googleg/v6/24px.svg) |
| Higgsfield | [higgsfield.svg](higgsfield.svg) | Official Higgsfield homepage navigation logomark | [Скачать / открыть](https://higgsfield.ai/) |
| Perplexity | [perplexity.svg](perplexity.svg) | Simple Icons brand catalog (owner website blocks automated download with HTTP 403) | [Скачать / открыть](https://raw.githubusercontent.com/simple-icons/simple-icons/develop/icons/perplexity.svg) |
| Spotify | [spotify.svg](spotify.svg) | Simple Icons monochrome Spotify logo | [Скачать / открыть](https://raw.githubusercontent.com/simple-icons/simple-icons/develop/icons/spotify.svg) |

## Подготовка файлов

- **Apple:** Exact path extracted from the official inline navigation SVG. ViewBox tightened to original path bounds; geometry unchanged.
- **Canva:** Exact script C path from Canva logos/svg/Canva Icon logo.svg. Color circle and gradients omitted for monochrome styling; original C geometry preserved with tightly cropped viewBox. Linked from https://www.canva.dev/docs/apps/rest-apis/brand-guidelines/.
- **CapCut:** Exact original ribbon symbol subpaths extracted from the inline 106x20 header logo; wordmark omitted and viewBox cropped to 25.463x20. No logo geometry redrawn.
- **ChatGPT / OpenAI Blossom:** Downloaded 2026-10-09. Extracted OpenAI-logos/SVGs/OAI_OpenAI-Blossom_Black.svg. Preserved original official path; adjusted viewBox to its measured bounds, removing transparent layout margins. Official guidelines: https://openai.com/brand/.
- **Claude:** Downloaded 2026-10-09. Extracted the original star logomark path from the ClaudeWordmark inline SVG (the separate wordmark path was omitted). Original path and brand color retained; viewBox covers the 125 × 125 logomark.
- **Duolingo:** Original, unchanged monochrome Duolingo app mark downloaded from Simple Icons. Rounded-square silhouette, eyes, pupils, beak and all path geometry preserved. Local CSS applies site palette without modifying this SVG.
- **FaceApp:** Original official face logomark paths and gradients preserved. Removed only the two rounded tile background/border rectangles and tightened viewBox to original face path bounds, leaving a transparent mark suitable for a CSS alpha mask. No redraw.
- **Gamma:** Official Gamma_Symbol_Black.svg paths unchanged, including tilted G and floating portal/shadow. Metadata/comments removed. Download folder linked from https://brand.gamma.app/; current 2025+ brand identity, not the retired purple logo.
- **Gemini:** Downloaded 2026-10-09. URL discovered in current https://gemini.google.com/ page. Extracted the official complete sparkle outline from the asset clipPath, without changing path data. Omitted internal gradient-only layers so the original silhouette can use the site monochrome CSS mask.
- **Google:** Downloaded 2026-10-09. Original four colored G paths retained, including all detail. Removed only invisible fill=none layout rectangle and adjusted viewBox to measured bounds.
- **Higgsfield:** Exact hf-logo__glyph path extracted from official inline SVG. CurrentColor replaced with black for a standalone alpha mask; viewBox tightened to path bounds; geometry unchanged.
- **Perplexity:** Downloaded 2026-10-09. Exact existing catalog path, not redrawn. Catalog source metadata points to https://www.perplexity.ai. Changed only transparent viewBox margins for consistent displayed scale. Simple Icons asset license: CC0-1.0; brand trademark remains with owner.
- **Spotify:** Downloaded 2026-10-13. Original, unchanged SVG downloaded from the Simple Icons repository; circular mark and all path geometry preserved. Local CSS applies the site palette with an alpha mask. Simple Icons asset license: CC0-1.0; brand trademark remains with owner.
