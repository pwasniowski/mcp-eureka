# Changelog

Format: [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) +
[Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [1.4.1] - 2026-12-02

### Naprawione
- Pelny tekst odpowiedzi jest teraz takze w `structuredContent.text`. Claude Code pokazuje modelowi tylko `structuredContent`, gdy jest obecne - tekst z `content` (np. sklad zarzadu, tresc przepisu, uzasadnienie) do niego nie docieral (zgloszone 2026-12-02).
- Jedno automatyczne ponowienie zapytania do EUREKI po timeoucie, zerwanym polaczeniu lub HTTP 502/503/504 (zgloszone: timeout 30 s, drugie wywolanie przechodzilo). Limit pojedynczej proby 25 s. Bledy 4xx nie sa ponawiane.

## [1.4.0] - 2026-12-01

Fork `pwasniowski/mcp-eureka`, paczka `@legal-link/mcp-eureka`. Zmiana kontraktu
`search` (nowy parametr `autoRefine`, nowa wartosc `sort="auto"` jako domyslna) -
descriptor lock (`test/tools.lock.json`) zalozony na tej wersji.

### Fixed

- **Dlugie zapytania opisowe dawaly szum** (live: "należyta staranność ... art. 15d ustawy
  o CIT ..." -> IP Box, faktury korygujace). Przyczyna: EUREKA dopasowuje slowa rozmyto,
  a ranking ES faworyzuje stare dokumenty. Nowy `autoRefine` (domyslnie wlaczony):
  - odwolanie do przepisu (`art. 15d ust. 1 pkt 2 ustawy o CIT`, `updop`, `ustawy o VAT`...)
    szukane jako DOKLADNA fraza z pelna nazwa ustawy; przy <3 trafieniach fraza jest luzowana
    (bez ust./pkt, bez ustawy); bez nazwy ustawy - ostrzezenie;
  - dlugie zdania skracane do slow kluczowych (bez slow funkcyjnych);
  - krotkie hasla (2-5 slow) najpierw jako fraza, potem slowa;
  - pula 50 dopasowan przeszeregowana lokalnie po rdzeniach slow kluczowych w tezie
    i zgodnosci podatku z kodem sygnatury (4010 CIT / 4011 PIT / 4012 VAT).
  Odpowiedz pokazuje, co zrobiono (`[autoRefine]`, `structuredContent.effective_query`,
  `refinement`). `autoRefine=false` albo `fullPhrase=true` = zapytanie 1:1.
- **Domyslne sortowanie zwracalo interpretacje z 2020 r. dla art. 15d.** Nowy `sort="auto"`
  (domyslny): przepis/fraza -> najnowsze pierwsze; opis -> hybryda 25 najtrafniejszych +
  25 najnowszych, przeszeregowana. `trafnosc`/`data_desc`/`data_asc` bez zmian.
- Ostrzezenia o jakosci: `[slabe wyniki]` (tezy nie zawieraja slow kluczowych - z gotowymi
  poprawkami zapytania) i `[aktualnosc]` (mediana wynikow starsza niz 3 lata - podpowiedz
  `dateFrom`/`data_desc`); w `structuredContent.quality_hints`.
- `search_by_signature`: sygnatura normalizowana (spacje, male litery - filtr EUREKI jest
  czuly na wielkosc liter); brak dokladnego trafienia -> wyszukiwanie sygnatury jako frazy
  (oznaczone).
- `suggest`: odsiewa obciete podpowiedzi (`art. `, `art.3` dla "art. 15d"); przy braku
  podpowiedzi dla przepisu odsyla do `search`.
- Walidacja `dateFrom`/`dateTo` (YYYY-MM-DD) - wczesniej zly format szedl do EUREKI.

### Added (port z matematicsolutions/mcp-eureka 0.2.0)

- Walidacja typow argumentow wobec `inputSchema` + kod bledu `invalid_args` (zly typ,
  zla wartosc `sort`/`section`, zly format daty). Brak wymaganego nadal `missing_arg`.
- `test/invalid-args.mjs` (conformance, generyczny), `test/descriptor-lock.mjs` +
  `test/tools.lock.json`, `test/drift.mjs` (INSTRUCTIONS vs TOOLS/ErrorCode),
  `.github/workflows/ci.yml`. `npm test` = drift + offline.
- Testy offline autoRefine/rerank/podpowiedzi/sygnatur (`test/parse.mjs`); smoke LIVE:
  art. 15d (fraza, CIT, bez IP Box, swieze wyniki), sygnatura malymi literami, suggest.

### Changed

- Paczka `@legal-link/mcp-eureka`, repozytorium `github.com/pwasniowski/mcp-eureka`
  (repository/homepage/bugs, link w bledzie `api_changed`). README: instalacja
  `npx -y github:pwasniowski/mcp-eureka` + konfiguracja Claude Desktop.

### Security

- `npm audit fix`: 10 doradztw (2 krytyczne, 6 wysokich) -> 0; `@modelcontextprotocol/sdk`
  1.29.0 -> 1.32.2. Ekspozycja byla bliska zera (transport stdio, zaleznosci HTTP SDK
  nieladowane).

## [1.3.1] i wczesniejsze

Historia w `git log` (sekcje + offset w `get_interpretation`, sortowanie po trafnosci,
wykrywanie pulapki bez diakrytykow, bezpiecznik `api_changed`, `fullPhrase`,
`structuredContent.interpretation`).
