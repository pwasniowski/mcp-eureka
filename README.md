# mcp-eureka

## Instalacja (zalecana, Windows / macOS / Linux)

Jednorazowo w terminalu (wymaga Node.js 20+):

```bash
npm install -g https://github.com/pwasniowski/mcp-eureka/archive/refs/heads/main.tar.gz
```

Potem w `claude_desktop_config.json` (sciezke do folderu sprawdzisz komenda `npm root -g`):

```json
"eureka": { "command": "node", "args": ["<npm root -g>/@legal-link/mcp-eureka/dist/index.js"] }
```

Windows, domyslnie: `C:\\Users\\<uzytkownik>\\AppData\\Roaming\\npm\\node_modules\\@legal-link\\mcp-eureka\\dist\\index.js`.
Aktualizacja: ta sama komenda `npm install -g ...`, potem restart Claude.

Gotowy `dist/` jest w repozytorium, wiec instalacja niczego nie kompiluje (kilka sekund).
Uruchamianie przez `npx -y github:...` (opisane nizej) tez dziala, ale przy pierwszym starcie
bywa wolniejsze niz limit startu Claude Desktop.


MCP server dla polskich **interpretacji indywidualnych** (Dyrektor Krajowej
Informacji Skarbowej) przez **publiczne API systemu EUREKA** Ministerstwa
Finansów (`eureka.mf.gov.pl`).

## Po co

`mcp-eureka` daje Claude'owi dostęp do realnych interpretacji indywidualnych
— z sygnaturą, tezą, treścią i linkiem — zamiast zgadywania z pamięci.

**Zakres:** tylko interpretacje indywidualne (`KATEGORIA_INFORMACJI = 1`).

## Instalacja (prosto z GitHuba)

Bez klonowania i bez publikacji w npm — `npx` pobiera repozytorium, a skrypt
`prepare` kompiluje serwer przy instalacji (wymagany Node 18+ i `git` w PATH):

```bash
npx -y github:pwasniowski/mcp-eureka
```

**Claude Desktop** — `claude_desktop_config.json` (macOS:
`~/Library/Application Support/Claude/`, Windows: `%APPDATA%\Claude\`):

```json
{
  "mcpServers": {
    "eureka": {
      "command": "npx",
      "args": ["-y", "github:pwasniowski/mcp-eureka"]
    }
  }
}
```

**Claude Code:**

```bash
claude mcp add eureka -- npx -y github:pwasniowski/mcp-eureka
```

> **Windows:** jeśli `npx` nie odpala się bezpośrednio, użyj
> `claude mcp add eureka -- cmd /c "npx -y github:pwasniowski/mcp-eureka"`
> (w Claude Desktop: `"command": "cmd", "args": ["/c", "npx", "-y", "github:pwasniowski/mcp-eureka"]`).

Po publikacji w npm jako `@legal-link/mcp-eureka` działa też
`npx -y @legal-link/mcp-eureka`. Projekt jest forkiem
[matematicsolutions/mcp-eureka](https://github.com/matematicsolutions/mcp-eureka) (MIT).

## Tooly

- **`search(query, dateFrom?, dateTo?, searchInContent?, fullPhrase?, sort?, autoRefine?, pageSize?, pageNumber?)`**
  — wyszukiwanie po słowach kluczowych lub po przepisie (`art. 15d ustawy o CIT`).
  **autoRefine** (domyślnie włączony) szuka przepisu jako frazy z pełną nazwą
  ustawy, skraca długie zdania do słów kluczowych, krótkie hasła próbuje najpierw
  jako frazę i przeszeregowuje pulę wyników po słowach kluczowych w tezie.
  `sort="auto"` (domyślnie): przepis → najnowsze pierwsze; opis → hybryda
  trafność + najnowsze. `dateFrom` zawęża do aktualnej linii KIS. Odpowiedź
  zawiera linie `[autoRefine]` (co zrobiono z zapytaniem) i ostrzeżenia
  `[slabe wyniki]` / `[aktualnosc]`. Zob. [Recall i precyzja](#recall-i-precyzja-jak-pytać-eurekę).
- **`get_interpretation(id, section?, offset?, maxChars?)`** — treść
  interpretacji po `ID_INFORMACJI`. Zwraca metadane, pełną tezę i **fragment**
  treści (domyślnie 15 000 znaków) wraz z **mapą sekcji**. Treść jest
  oczyszczana z HTML i **sklejana w płynne akapity** (`reflowText`) — bez
  „porozrywanych" pojedynczych wierszy. Zob. [Długie dokumenty](#długie-dokumenty-sekcje-i-offset).
- **`search_by_signature(signature)`** — skrót: szukaj po sygnaturze KIS
  (np. `0115-KDST2-2.4011.218.2026.2.KK`; wielkość liter i spacje bez znaczenia,
  działa też początek sygnatury; brak dokładnego trafienia → wyszukiwanie frazy).
- **`suggest(phrase)`** — podpowiedzi fraz (autocomplete; obcięte podpowiedzi
  typu `art. ` są odsiewane — przepisy szukaj przez `search`).

Każda zwrotka zawiera `structuredContent.citations`:
`title`, `url` (`eureka.mf.gov.pl/informacje/podglad/{id}`), `signature`, `date`,
`author`, `snippet`, `doc_id`.

`get_interpretation` dodatkowo zwraca `structuredContent.interpretation`
(sygnatura, daty, teza, `content_chunk`, `content_range`, `has_more`,
`next_offset`, `sections`, url) — bo część klientów MCP (m.in. konektory
claude.ai) pokazuje modelowi **wyłącznie** `structuredContent`; bez tego treść
ginęła mimo obecności w `content`.

## Długie dokumenty: sekcje i offset

Interpretacje KIS bywają bardzo długie — **90 tys. znaków to norma** — i mają
stałą strukturę:

```
nagłówek → stan faktyczny → pytanie → stanowisko wnioskodawcy
        → OCENA STANOWISKA + uzasadnienie organu → pouczenie
```

**Uzasadnienie organu leży ok. 60–70% długości dokumentu.** Oznacza to, że
fragment liczony od początku pokazuje wyłącznie stan faktyczny — czyli to, co
napisał wnioskodawca, a nie to, jak organ uzasadnił rozstrzygnięcie. Dlatego
`get_interpretation` przyjmuje:

| Parametr | Działanie |
|---|---|
| `section="uzasadnienie"` | skok do oceny stanowiska i argumentacji organu |
| `offset=N` | przewinięcie o N znaków (wartość podpowiadana w odpowiedzi) |
| `maxChars=N` | rozmiar fragmentu, 500–50 000, domyślnie 15 000 |

Dostępne sekcje: `stan_faktyczny`, `pytanie`, `stanowisko`, `uzasadnienie`,
`rozstrzygniecie`, `pouczenie`. Każda odpowiedź zawiera mapę wykrytych sekcji z
pozycjami znakowymi oraz — gdy dokument się nie zmieścił — jawne `[...] To
FRAGMENT` z gotowym `offset` do dalszego ciągu. Model dostaje więc informację,
że widzi część dokumentu, i wie, jak sięgnąć po resztę.

> Limit istnieje z powodu budżetu tokenów: 90 tys. znaków to ok. 30 tys.
> tokenów na jeden dokument. Stronicowanie jest świadomym kompromisem — całość
> pozostaje dostępna, ale model pobiera ją porcjami.

## Recall i precyzja: jak pytać EUREKĘ

Sam dostęp do bazy nie wystarcza — liczy się, czy agent dostaje **wszystkie**
istotne interpretacje (recall) i czy **nie dostaje nieistotnych** (precyzja).
Wyszukiwarka EUREKI to Elasticsearch z rozmytym dopasowaniem po rdzeniach słów,
co daje kilka pułapek. Wszystkie poniższe liczby zmierzone na żywym API
2026-07-31 (skrypty w historii commitów):

**0. Przepis zamiast opisu (1.4.0, zmierzone 2026-12-01).** Zapytanie
*„należyta staranność przy weryfikacji kontrahentów art. 15d ustawy o CIT
płatności gotówkowe"* dawało w czołówce mechanizm podzielonej płatności, opłaty
za CRM i art. 15e. Fraza *„art. 15d ustawy o podatku dochodowym od osób
prawnych"* (`fullPhrase`) → 273 dopasowania, wszystkie o art. 15d. Stąd
autoRefine: przepis jest wyciągany jako fraza z rozwiniętym skrótem ustawy
(CIT/PIT/VAT/PCC/Ordynacja), a reszta słów tylko przeszeregowuje wyniki. Ranking
ES EUREKI faworyzuje dokumenty z lat 2010–2013 (np. *„ulga badawczo-rozwojowa"*
bez frazy → zwolnienia CIT z 2010 r.), dlatego `sort="auto"` dla przepisu daje
najnowsze, a dla opisu łączy 25 najtrafniejszych z 25 najnowszymi.

**1. Sortowanie po trafności, nie po dacie (dla zapytań opisowych).** To była najpoważniejsza wada
wcześniejszych wersji. Zapytanie *„50% koszty uzyskania przychodów aktor prawa
autorskie"* (2 622 dopasowania):

| Sortowanie | Czołówka wyników |
|---|---|
| po dacie (`data_desc`) | licencje na oprogramowanie, UPO polsko-belgijska, IP Box, WHT — **zero w temat** |
| po trafności (**domyślne**) | *„Czy wnioskodawca ma prawo zastosować 50% koszty uzyskania przychodu?"*, honorarium autorskie, art. 22 ust. 9 pkt 3 — **wszystkie w temat** |

Przy tysiącach rozmytych dopasowań sortowanie po dacie zwracało 10
najnowszych zamiast 10 najtrafniejszych.

**2. Polskie znaki są obowiązkowe.** EUREKA **nie normalizuje** diakrytyków:

| Zapytanie | Trafienia |
|---|---|
| `podwyzszone koszty uzyskania` | **0** |
| `podwyższone koszty uzyskania` | **293 077** |
| `dzialalnosc badawczo-rozwojowa` | 99 |
| `działalność badawczo-rozwojowa` | 31 729 |

To najczęstsza cicha przyczyna pustego wyniku. Konektor **wykrywa** zapytania
wyglądające na polskie bez diakrytyków i zwraca ostrzeżenie zamiast milczącego
zera. Z tego samego powodu instrukcje dla modelu są pisane poprawną
polszczyzną — model naśladuje język promptu, a wersja bez ogonków uczyła go
formułować zapytania, które nie trafiają.

**3. Liczba dopasowań jest zawyżona.** `aktor` daje 14 322 dopasowania, co nie
znaczy 14 322 interpretacji o aktorach. Przy wyniku > 1000 konektor dopisuje
modelowi ostrzeżenie, żeby nie raportował tej liczby jako liczby trafnych
interpretacji.

**4. Krótkie zapytania i kilka podejść.** 2–4 słowa kluczowe biją całe zdanie,
a kilka wąskich zapytań bije jedno szerokie — terminologia KIS bywa inna niż
potoczna (`honorarium autorskie` vs `50% koszty uzyskania` vs `prawa pokrewne
artysty wykonawcy`). Zero wyników to zwykle wada zapytania, nie brak
interpretacji.

## Bezpiecznik na dryf API (`api_changed`)

API EUREKI jest nieoficjalne i może się zmienić bez zapowiedzi. Konektor
waliduje strukturę każdej odpowiedzi: gdy znikną krytyczne pola
(`ID_INFORMACJI`, `SYG`/`TEZA`, `dokument.fields`, `suggestion`), zwraca
jawny błąd **`[api_changed]`** z prośbą o zgłoszenie issue — zamiast cichego
pustego wyniku, który kosztuje godziny zgadywania. Kosmetyczne zmiany
kontraktu (nowe pola, przestawiona kolejność) nie wywracają konektora.

## Stack

- Node 18+, stdio, `@modelcontextprotocol/sdk`
- `https` + czyste **JSON API REST** (bez scrapowania HTML)
- Bez klucza API, bez logowania. Throttle ~350 ms (≈3 req/s).
- Ważny certyfikat SSL (brak `rejectUnauthorized:false`).

## Kontrakt API (nieoficjalny, odtworzony 2026-06)

Baza: `https://eureka.mf.gov.pl/api/public/v1`

- `POST /wyszukiwarka/informacje?size=&page=&sort=ID_INFORMACJI,DESC`
  body: `{ filter:{KATEGORIA_INFORMACJI:[1]}, columns:[...], searchQuery, searchInContent, ... }`
- `GET /informacje/{id}` → pełny dokument (`dokument.fields[]`: SYG, TEZA, DT_WYD, TRESC_INTERESARIUSZ, …)
- `GET /wyszukiwarka/sugestie/{fraza}` → podpowiedzi
- `GET /parametry-wyszukiwarki/all` → słowniki filtrów (fasety)

To **nieoficjalne** API SPA — może się zmienić bez zapowiedzi.

## Build + uruchomienie

```bash
npm install
npm run build
node dist/index.js   # serwer na stdio
```

## Testy

```bash
npm test                  # drift (INSTRUCTIONS vs TOOLS/ErrorCode) + offline
                          # parsowanie/formattery/autoRefine na fixture'ach
npm run test:descriptors  # tools/list vs test/tools.lock.json (po celowej zmianie:
                          # node test/descriptor-lock.mjs --update)
npm run test:conformance  # zle typy argumentow -> invalid_args (generyczny)
npm run smoke             # LIVE - pelny przebieg 4 tooli po stdio przeciwko
                          # eureka.mf.gov.pl (throttled; EUREKA miewa przerwy)
```

## Skrypt pomocniczy: porządkowanie plików `.md`

`scripts/format-md.mjs` skleja „porozrywany" tekst interpretacji zapisany do pliku
Markdown (każda wizualna linia źródła bywa osobnym łamaniem) w płynne akapity,
zachowując wypunktowania. Działa **wyłącznie** na sekcji pod nagłówkiem
`## Pełna treść`; nagłówek z metadanymi pozostaje nietknięty. Bez zależności,
czysty Node (UTF-8 natywnie).

```bash
node scripts/format-md.mjs sciezka/do/pliku.md      # jeden plik
node scripts/format-md.mjs sciezka/do/folderu        # wszystkie .md w folderze
```

## Konfiguracja ręczna (alternatywa)

W `.mcp.json` projektu (obok innych serwerów). Podaj ścieżkę do `dist/index.js`:

```json
{
  "mcpServers": {
    "eureka": {
      "command": "node",
      "args": ["/sciezka/do/mcp-eureka/dist/index.js"]
    }
  }
}
```

> **Windows:** jeśli `node` nie jest w PATH, podaj pełną ścieżkę do `node.exe`, np.
> `"command": "C:\\Program Files\\nodejs\\node.exe"` oraz
> `"args": ["C:\\Users\\TwojUser\\mcp-servers\\mcp-eureka\\dist\\index.js"]`.

## Uwaga prawna

Interpretacja indywidualna chroni **tylko wnioskodawcę** i tylko w jego stanie
faktycznym. To nie źródło prawa ani linia orzecznicza sensu stricto. Cytuj z tą
świadomością.

## Podziękowania

Architektura (transport stdio, kontrakt `structuredContent.citations`, układ tooli
i obsługa błędów) wzorowana na **`mcp-nsa`** autorstwa **Wiesława Mazura** — zestawie
konektorów MateMatic do polskiego orzecznictwa.

## Licencja

MIT © 2026 Mateusz Bednarski. Zobacz [LICENSE](LICENSE).
