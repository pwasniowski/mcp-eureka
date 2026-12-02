#!/usr/bin/env node
// MCP server - polskie interpretacje indywidualne (Krajowa Informacja Skarbowa)
// przez PUBLICZNE API systemu EUREKA Ministerstwa Finansow (eureka.mf.gov.pl).
//
// Zamyka luke, ktorej nie pokrywa ani SAOS, ani CBOSA: interpretacje indywidualne
// prawa podatkowego (ulga B+R, IP Box, VAT, CIT, PIT, WHT, etc.). To tu zyje
// stanowisko organu na konkretny stan faktyczny - codzienny material doradcy.
//
// Stack: Node 18+, stdio, @modelcontextprotocol/sdk, https + JSON (czyste API REST).
// Wzorzec architektoniczny: matematicsolutions/mcp-nsa (ten sam kontrakt
// structuredContent.citations). EUREKA ma WAZNY certyfikat SSL - bez insecure agenta.
//
// Tooly:
//   - search             - po slowach kluczowych (+ zakres dat, opcja pelnej tresci)
//   - get_interpretation - tresc interpretacji po ID, porcjami (sekcje + offset;
//                          uzasadnienie organu lezy na koncu dokumentu)
//   - search_by_signature- skrot: szukaj po sygnaturze (np. "0115-KDST2-2.4011.218.2026.2.KK")
//   - suggest            - podpowiedzi fraz (autocomplete)
//
// ZAKRES: tylko interpretacje indywidualne (KATEGORIA_INFORMACJI = [1]).

import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
    CallToolRequestSchema,
    ListToolsRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
import https from "https";

// ---------------------------------------------------------------------------
// Konfiguracja API EUREKA (potwierdzona empirycznie, read-only, 2026-06)
// ---------------------------------------------------------------------------

const BASE_URL = "https://eureka.mf.gov.pl/api/public/v1";
const DOC_UI_URL = (id: string) =>
    `https://eureka.mf.gov.pl/informacje/podglad/${id}`;
const HTTP_TIMEOUT_MS = 25000;
const USER_AGENT =
    "Mozilla/5.0 (compatible; mcp-eureka/1.0; MCP connector for KIS individual tax rulings)";

// KATEGORIA_INFORMACJI w slowniku EUREKA: 1 = "Interpretacja indywidualna",
// 2 = "Zmiana interpretacji indywidualnej". Faseta przyjmuje TABLICE LICZB.
// Zakres ustalony z uzytkownikiem: tylko interpretacje indywidualne.
const CATEGORY_INDIVIDUAL: number[] = [1];

// Kolumny (projekcja) zwracane przez wyszukiwarke. Serwer rozwiazuje slownikowe
// ID do etykiet (AUTOR -> "Dyrektor KIS", KATEGORIA -> "Interpretacja indywidualna").
const SEARCH_COLUMNS = [
    "ID_INFORMACJI",
    "SYG",
    "TEZA",
    "AUTOR",
    "DT_WYD",
    "DATA_PUBLIKACJI",
];

// Sortowanie. POMINIECIE parametru `sort` = domyslne sortowanie Elasticsearcha
// po TRAFNOSCI (backend EUREKI to ES - odpowiedz zawiera elasticDocumentId).
//
// To NIE jest kosmetyka. Zmierzone 2026-07-31 na zapytaniu "50% koszty uzyskania
// przychodow aktor prawa autorskie" (2622 dopasowania):
//   sort=ID_INFORMACJI,DESC -> licencje na oprogramowanie, UPO polsko-belgijska,
//                              IP Box, WHT... zero trafien w temat
//   bez sort                -> "Czy wnioskodawca ma prawo zastosowac 50% koszty
//                              uzyskania przychodu?", honorarium autorskie,
//                              art. 22 ust. 9 pkt 3... same trafienia w temat
// Przy kilku tysiacach rozmytych dopasowan sortowanie po dacie zwracalo
// 10 NAJNOWSZYCH zamiast 10 NAJTRAFNIEJSZYCH.
const SORT_MODES = {
    trafnosc: undefined, // brak parametru sort -> ranking ES po _score
    data_desc: "ID_INFORMACJI,DESC",
    data_asc: "ID_INFORMACJI,ASC",
} as const;

// "auto" (domyslne od 1.4.0): zapytanie o PRZEPIS (fraza "art. 15d ustawy o
// podatku dochodowym od osób prawnych") daje waski, trafny zbior - wtedy
// najcenniejsze jest najnowsze stanowisko -> data_desc. Zapytanie opisowe
// (rozmyte dopasowanie, tysiace trafien) -> trafnosc, jak dotad.
export type SortMode = keyof typeof SORT_MODES;
export type SortParam = SortMode | "auto";
export const SORT_KEYS: SortParam[] = ["auto", ...(Object.keys(SORT_MODES) as SortMode[])];

export function resolveSort(sort: SortParam | undefined, mode: string, fullPhrase: boolean): SortMode {
    if (sort && sort !== "auto") return sort;
    return mode === "article" || fullPhrase ? "data_desc" : "trafnosc";
}

// ---------------------------------------------------------------------------
// Klient HTTP (JSON, GET/POST)
// ---------------------------------------------------------------------------

interface HttpOpts {
    method: "GET" | "POST";
    path: string;
    query?: Record<string, string | number>;
    body?: unknown;
}

/** Blad przejsciowy: timeout, zerwane polaczenie albo 502/503/504 EUREKI. */
export function bladPrzejsciowy(err: unknown): boolean {
    const e = err as { code?: string; message?: string };
    return (
        ["ECONNRESET", "ECONNREFUSED", "EPIPE", "ETIMEDOUT", "EAI_AGAIN"].includes(e?.code ?? "") ||
        /HTTP timeout|socket hang up|network socket disconnected|^HTTP 50[234] /i.test(e?.message ?? "")
    );
}

/** 1.4.1: jedno automatyczne ponowienie po bledzie przejsciowym (zgloszone 2026-12-02:
 *  timeout 30 s, drugie wywolanie recznie przeszlo). Bledy 4xx nie sa ponawiane. */
async function httpJson<T>(opts: HttpOpts): Promise<T> {
    try {
        return await httpJsonRaz<T>(opts);
    } catch (err) {
        if (!bladPrzejsciowy(err)) throw err;
        await new Promise((r) => setTimeout(r, 1500));
        return httpJsonRaz<T>(opts);
    }
}

async function httpJsonRaz<T>(opts: HttpOpts): Promise<T> {
    const { method, path, query, body } = opts;
    const qs = query
        ? "?" +
          Object.entries(query)
              .map(
                  ([k, v]) =>
                      `${encodeURIComponent(k)}=${encodeURIComponent(String(v))}`,
              )
              .join("&")
        : "";
    const url = `${BASE_URL}${path}${qs}`;
    const payload = body !== undefined ? JSON.stringify(body) : undefined;

    return new Promise<T>((resolve, reject) => {
        const headers: Record<string, string> = {
            "User-Agent": USER_AGENT,
            Accept: "application/json",
            "Accept-Language": "pl-PL,pl;q=0.9,en;q=0.5",
        };
        if (payload !== undefined) {
            headers["Content-Type"] = "application/json";
            headers["Content-Length"] = String(Buffer.byteLength(payload));
        }

        const req = https.request(
            url,
            { method, headers, timeout: HTTP_TIMEOUT_MS },
            (res) => {
                const chunks: Buffer[] = [];
                res.on("data", (c) => chunks.push(c));
                res.on("end", () => {
                    const text = Buffer.concat(chunks).toString("utf8");
                    const status = res.statusCode ?? 0;
                    if (status >= 400) {
                        reject(
                            new Error(
                                `HTTP ${status} ${res.statusMessage ?? ""} for ${url} :: ${text.slice(0, 300)}`,
                            ),
                        );
                        return;
                    }
                    try {
                        resolve(JSON.parse(text) as T);
                    } catch (e) {
                        reject(
                            new Error(
                                `JSON parse error for ${url}: ${(e as Error).message}`,
                            ),
                        );
                    }
                });
                res.on("error", reject);
            },
        );
        req.on("error", reject);
        req.on("timeout", () => {
            req.destroy(new Error(`HTTP timeout ${HTTP_TIMEOUT_MS}ms for ${url}`));
        });
        if (payload !== undefined) req.write(payload);
        req.end();
    });
}

// ---------------------------------------------------------------------------
// Throttle - grzecznie wobec MF (~3 req/s)
// ---------------------------------------------------------------------------

const MIN_INTERVAL_MS = 350;
let lastRequestAt = 0;
async function throttled<T>(fn: () => Promise<T>): Promise<T> {
    const wait = Math.max(0, MIN_INTERVAL_MS - (Date.now() - lastRequestAt));
    if (wait > 0) await new Promise((r) => setTimeout(r, wait));
    lastRequestAt = Date.now();
    return fn();
}

// ---------------------------------------------------------------------------
// Helpery tekstowe
// ---------------------------------------------------------------------------

function asText(v: unknown): string | undefined {
    if (v === undefined || v === null) return undefined;
    if (Array.isArray(v)) return v.map((x) => String(x)).filter(Boolean).join("; ");
    return String(v);
}

function trimDate(v: string | undefined): string | undefined {
    if (!v) return undefined;
    const m = v.match(/^(\d{4}-\d{2}-\d{2})/);
    return m ? m[1] : v;
}

function decodeEntities(s: string): string {
    const named: Record<string, string> = {
        "&nbsp;": " ",
        "&amp;": "&",
        "&lt;": "<",
        "&gt;": ">",
        "&quot;": '"',
        "&apos;": "'",
        "&sect;": "§",
        "&middot;": "·",
        "&bull;": "•",
        "&ndash;": "–",
        "&mdash;": "—",
        "&hellip;": "…",
        "&laquo;": "«",
        "&raquo;": "»",
        "&bdquo;": "„",
        "&ldquo;": "“",
        "&rdquo;": "”",
        "&sbquo;": "‚",
        "&lsquo;": "‘",
        "&rsquo;": "’",
        "&deg;": "°",
        "&times;": "×",
        "&divide;": "÷",
        "&euro;": "€",
        "&copy;": "©",
        "&reg;": "®",
    };
    return s
        .replace(/&[a-zA-Z]+;/g, (m) => named[m] ?? m)
        .replace(/&#(\d+);/g, (_m, n) => String.fromCharCode(parseInt(n, 10)))
        .replace(/&#x([0-9a-fA-F]+);/g, (_m, n) =>
            String.fromCharCode(parseInt(n, 16)),
        )
        .replace(/\u00A0/g, " ");
}

// Usuwa HTML i zamienia bloki na sensowne lamania. Wynik bywa "porozrywany"
// (kazda wizualna linia zrodla to osobny <br>), dlatego nastepnie przepuszczamy
// go przez reflowText(), ktory sklei zawijane wiersze w plynne akapity.
export function stripHtml(s: string): string {
    const t = s
        .replace(/<\s*(script|style)[^>]*>[\s\S]*?<\/\s*\1\s*>/gi, "")
        .replace(/<\s*br\s*\/?\s*>/gi, "\n")
        .replace(/<\s*li[^>]*>/gi, "\n• ")
        .replace(
            /<\s*\/\s*(p|div|tr|li|ul|ol|h[1-6]|table|blockquote)\s*>/gi,
            "\n\n",
        )
        .replace(/<[^>]+>/g, " ");
    return decodeEntities(t)
        .replace(/[ \t]+/g, " ")
        .replace(/ *\n */g, "\n")
        .replace(/\n{3,}/g, "\n\n")
        .trim();
}

// Skleja "porozrywane" wiersze w plynne akapity. W obrebie bloku (tekst oddzielony
// pusta linia) laczy zawijane wiersze spacja, ale: zaczyna nowy wiersz przed
// wypunktowaniem (1) / a) / - / § / art. / ust. / pkt / lit.) oraz lamie po
// dwukropku (zwykle wprowadza liste). Akapity rozdzielone pusta linia.
export function reflowText(text: string): string {
    const norm = text.replace(/\r\n?/g, "\n");
    const blocks = norm.split(/\n{2,}/);
    const listRe =
        /^(\d+[.)]\s|[a-zA-Z]\)\s|[-–•*]\s|§\s?\d|art\.\s|ust\.\s|pkt\s|lit\.\s)/;
    const out: string[] = [];
    for (const block of blocks) {
        const lines = block
            .split("\n")
            .map((l) => l.trim())
            .filter((l) => l.length > 0);
        if (lines.length === 0) continue;
        const paras: string[] = [];
        let cur = "";
        for (let i = 0; i < lines.length; i++) {
            const line = lines[i];
            if (cur === "") cur = line;
            else if (listRe.test(line)) {
                paras.push(cur);
                cur = line;
            } else cur += " " + line;
            if (/:$/.test(line) && i < lines.length - 1) {
                paras.push(cur);
                cur = "";
            }
        }
        if (cur) paras.push(cur);
        out.push(paras.join("\n"));
    }
    return out
        .join("\n\n")
        .replace(/[ \t]{2,}/g, " ")
        .trim();
}

// ---------------------------------------------------------------------------
// Bezpiecznik na dryf API (sugestia W. Mazura)
//
// API EUREKI jest nieoficjalne i moze sie zmienic bez zapowiedzi. Gdy znikna
// krytyczne pola (ID_INFORMACJI, SYG/TEZA, dokument.fields), lepiej zwrocic
// jasny blad `api_changed` niz cichy pusty wynik. Sprawdzamy tylko pola
// KRYTYCZNE - kosmetyczna zmiana kontraktu nie ma wywracac konektora.
// ---------------------------------------------------------------------------

const API_CHANGED_HINT =
    "Struktura odpowiedzi API EUREKI odbiega od znanego kontraktu (odtworzonego " +
    "2026-06) - prawdopodobnie MF przebudowalo system. Zglos to: " +
    "https://github.com/pwasniowski/mcp-eureka/issues";

// Zwraca opis niezgodnosci albo null, gdy ksztalt odpowiedzi wyszukiwarki OK.
export function searchDriftError(resp: unknown): string | null {
    if (typeof resp !== "object" || resp === null) {
        return "odpowiedz wyszukiwarki nie jest obiektem JSON";
    }
    const r = resp as SearchResponse;
    if (!Array.isArray(r.results)) {
        return "w odpowiedzi wyszukiwarki brak tablicy 'results'";
    }
    if (r.results.length === 0) return null; // pusty wynik to nie dryf
    if (!r.results.some((row) => row && row["ID_INFORMACJI"] !== undefined)) {
        return "wyniki wyszukiwarki nie zawieraja pola ID_INFORMACJI";
    }
    if (
        !r.results.some(
            (row) => row && (row["SYG"] !== undefined || row["TEZA"] !== undefined),
        )
    ) {
        return "wyniki wyszukiwarki nie zawieraja pol SYG/TEZA";
    }
    return null;
}

// Dryf pelnego dokumentu: 200 OK, pola sa, ale zaden ZNANY klucz nie wystepuje.
// Pusta lista fields to nie dryf (dokument moze nie istniec -> not_found).
export function detailDriftError(doc: unknown): string | null {
    if (typeof doc !== "object" || doc === null) {
        return "odpowiedz dokumentu nie jest obiektem JSON";
    }
    const fields = (doc as DocResponse).dokument?.fields;
    if (!Array.isArray(fields)) return "w dokumencie brak 'dokument.fields'";
    if (fields.length === 0) return null;
    const known = new Set([
        "SYG",
        "TEZA",
        "DT_WYD",
        "DATA_PUBLIKACJI",
        "TRESC_INTERESARIUSZ",
    ]);
    return fields.some((f) => known.has(f.key))
        ? null
        : "dokument.fields nie zawiera zadnego ze znanych pol (SYG/TEZA/DT_WYD/TRESC_INTERESARIUSZ)";
}

// Dryf sugestii: results istnieje, ale pozycje nie maja pola 'suggestion'.
export function suggestDriftError(resp: unknown): string | null {
    if (typeof resp !== "object" || resp === null) {
        return "odpowiedz sugestii nie jest obiektem JSON";
    }
    const r = resp as SuggestResponse;
    if (!Array.isArray(r.results)) {
        return "w odpowiedzi sugestii brak tablicy 'results'";
    }
    if (r.results.length === 0) return null;
    return r.results.some((x) => typeof x?.suggestion === "string")
        ? null
        : "pozycje sugestii nie zawieraja pola 'suggestion'";
}

// ---------------------------------------------------------------------------
// Wyszukiwanie
// ---------------------------------------------------------------------------

interface SearchParams {
    query?: string;
    signature?: string;
    dateFrom?: string;
    dateTo?: string;
    searchInContent?: boolean;
    fullPhrase?: boolean;
    sort?: SortMode;
    pageSize?: number;
    pageNumber?: number;
}

type EurekaRow = Record<string, string | string[]>;

interface SearchResponse {
    results?: EurekaRow[];
    totalHits?: number;
    elasticDocumentId?: string;
    sortMode?: string; // etykieta dokladana lokalnie, nie pochodzi z API
}

async function eurekaSearch(p: SearchParams): Promise<SearchResponse> {
    const filter: Record<string, unknown> = {
        KATEGORIA_INFORMACJI: CATEGORY_INDIVIDUAL,
    };
    // Dokladne dopasowanie po sygnaturze: SYG jako STRING w filtrze (potwierdzone:
    // string -> exact match 1 trafienie; tablica/searchQuery tokenizuja i gubia exact).
    if (p.signature) filter["SYG"] = p.signature;
    // Zakres dat wydania (DT_WYD). Pola *_start / *_end sa formatowane do YYYY-MM-DD
    // przez front EUREKI; przekazujemy tylko gdy podane.
    if (p.dateFrom) filter["DT_WYD_start"] = p.dateFrom;
    if (p.dateTo) filter["DT_WYD_end"] = p.dateTo;

    const body = {
        filter,
        columns: SEARCH_COLUMNS,
        searchInFullPhrase: p.fullPhrase ?? false,
        searchInContent: p.searchInContent ?? false,
        searchInSynonyms: false,
        searchQuery: p.query ?? "",
        additionalParameters: {},
        warunkiDodatkowe: [],
    };
    const size = Math.min(50, Math.max(1, p.pageSize ?? 10));
    const page = Math.max(0, (p.pageNumber ?? 1) - 1);

    // Domyslnie trafnosc: `sort` jest POMIJANY, nie ustawiany na inna wartosc.
    const sortSpec = SORT_MODES[p.sort ?? "trafnosc"];
    const query: Record<string, string | number> = { size, page };
    if (sortSpec !== undefined) query.sort = sortSpec;

    return throttled(() =>
        httpJson<SearchResponse>({
            method: "POST",
            path: "/wyszukiwarka/informacje",
            query,
            body,
        }),
    );
}

// ---------------------------------------------------------------------------
// Pelna interpretacja
// ---------------------------------------------------------------------------

interface DocField {
    key: string;
    value: string | string[];
    dataType?: string;
}
interface DocResponse {
    id?: number;
    nazwa?: string;
    dokument?: { fields?: DocField[] };
}

interface Interpretation {
    id: string;
    sygnatura?: string;
    kategoria?: string;
    dataWydania?: string;
    dataPublikacji?: string;
    teza?: string;
    tresc?: string;
}

async function eurekaGetDoc(id: string): Promise<{ safe: string; doc: DocResponse }> {
    const safe = id.replace(/[^0-9]/g, "");
    if (!safe) throw new Error("invalid id");
    const doc = await throttled(() =>
        httpJson<DocResponse>({ method: "GET", path: `/informacje/${safe}` }),
    );
    return { safe, doc };
}

// Czysta funkcja parsujaca (bez HTTP) - testowalna offline na fixture'ach.
export function parseInterpretation(doc: DocResponse, id: string): Interpretation {
    const map = new Map<string, string | string[]>();
    for (const f of doc.dokument?.fields ?? []) map.set(f.key, f.value);

    const trescRaw = asText(map.get("TRESC_INTERESARIUSZ")) ?? "";
    return {
        id,
        sygnatura: asText(map.get("SYG")),
        kategoria: doc.nazwa,
        dataWydania: trimDate(asText(map.get("DT_WYD"))),
        dataPublikacji: trimDate(asText(map.get("DATA_PUBLIKACJI"))),
        teza: asText(map.get("TEZA")),
        tresc: trescRaw ? reflowText(stripHtml(trescRaw)) : undefined,
    };
}

// ---------------------------------------------------------------------------
// Podpowiedzi
// ---------------------------------------------------------------------------

interface SuggestResponse {
    results?: { suggestion: string }[];
}

async function eurekaSuggest(phrase: string): Promise<SuggestResponse> {
    const enc = encodeURIComponent(phrase);
    return throttled(() =>
        httpJson<SuggestResponse>({
            method: "GET",
            path: `/wyszukiwarka/sugestie/${enc}`,
        }),
    );
}

// Odsiej smieci (np. "," tokeny) - zostaw frazy z min. 3 literami.
// Odsiej tez "obciete" podpowiedzi krotsze od samej frazy: dla "art. 15d"
// EUREKA zwraca "art. " i "art.3" - to szum, nie podpowiedz.
export function parseSuggestions(r: SuggestResponse, phrase?: string): string[] {
    const min = phrase ? phrase.trim().length : 0;
    return (r.results ?? [])
        .map((x) => x.suggestion)
        .filter((s) => typeof s === "string" && (s.match(/\p{L}/gu) ?? []).length >= 3)
        .map((s) => s.trim())
        .filter((s) => s.length >= min);
}

// ---------------------------------------------------------------------------
// Cytowania (kontrakt structuredContent.citations - jak w stacku MateMatic)
// ---------------------------------------------------------------------------

interface Citation {
    title: string;
    url: string;
    snippet?: string;
    signature?: string;
    author?: string;
    date?: string;
    doc_id: string;
}

export function rowCitation(row: EurekaRow): Citation {
    const id = asText(row["ID_INFORMACJI"]) ?? "";
    const sig = asText(row["SYG"]);
    const teza = asText(row["TEZA"]);
    return {
        title: sig
            ? `Interpretacja indywidualna ${sig}`
            : `Interpretacja indywidualna #${id}`,
        url: DOC_UI_URL(id),
        ...(teza && { snippet: teza.slice(0, 240) }),
        ...(sig && { signature: sig }),
        ...(asText(row["AUTOR"]) && { author: asText(row["AUTOR"]) }),
        ...(trimDate(asText(row["DT_WYD"])) && {
            date: trimDate(asText(row["DT_WYD"])),
        }),
        doc_id: id,
    };
}

export function interpretationCitation(d: Interpretation): Citation {
    return {
        title: d.sygnatura
            ? `Interpretacja indywidualna ${d.sygnatura}`
            : `Interpretacja indywidualna #${d.id}`,
        url: DOC_UI_URL(d.id),
        ...(d.teza && { snippet: d.teza.slice(0, 240) }),
        ...(d.sygnatura && { signature: d.sygnatura }),
        ...(d.dataWydania && { date: d.dataWydania }),
        doc_id: d.id,
    };
}

// ---------------------------------------------------------------------------
// Formattery (czlowieko/LLM-czytelne)
// ---------------------------------------------------------------------------

// Zapytanie "wyglada na polskie, ale bez diakrytykow" - najczestsza cicha
// przyczyna zera trafien. EUREKA NIE normalizuje znakow: zmierzone 2026-07-31
// "podwyzszone koszty uzyskania" = 0 trafien, "podwyższone koszty uzyskania"
// = 293 077. Wykrywamy rdzenie, ktore po polsku prawie zawsze maja diakrytyk.
const ASCII_TRAP_RE =
    /\b(?:tworc\w*|dzialalnosc\w*|swiadcz\w*|uslug\w*|przychod\w*|koszt(?:ow|y)?\b|wynagrodzen\w*|podwyzszon\w*|zrodl\w*|rozwojow\w*|wlasnosc\w*|nieruchomosc\w*|dzialk\w*|sprzedaz\w*|obowiazk\w*|zwolnien\w*|badawczo)\b/i;

export function asciiTrapHint(query?: string): string | null {
    if (!query) return null;
    if (/[ąćęłńóśźżĄĆĘŁŃÓŚŹŻ]/.test(query)) return null; // diakrytyki obecne
    return ASCII_TRAP_RE.test(query)
        ? "UWAGA: zapytanie nie zawiera polskich znakow diakrytycznych, a EUREKA " +
              "ich NIE normalizuje - 'podwyzszone' daje 0 trafien, 'podwyższone' " +
              "ponad 290 tys. Powtorz zapytanie z poprawna pisownia (ą/ć/ę/ł/ń/ó/ś/ź/ż)."
        : null;
}

// ---------------------------------------------------------------------------
// Doprecyzowanie zapytania (autoRefine)
//
// Zmierzone live 2026-12-01: ranking EUREKI dla zapytan opisowych jest slaby.
// "należyta staranność przy weryfikacji kontrahentów art. 15d ustawy o CIT
// płatności gotówkowe" -> czolowka: mechanizm podzielonej platnosci, oplaty za
// CRM, R&D (art. 15e). Natomiast FRAZA "art. 15d ustawy o podatku dochodowym od
// osób prawnych" (fullPhrase) -> 273 dopasowan, wszystkie o art. 15d CIT. Ludzie
// pisza "ustawy o CIT", a KIS w tresci prawie zawsze pelna nazwe ustawy.
//
// Dlatego:
//  1. odwolanie do przepisu ("art. 15d ust. 1 pkt 2 ustawy o CIT") wyciagamy jako
//     FRAZE z rozwinieta nazwa ustawy; gdy fraza daje <3 trafien - luzujemy ja
//     (bez ust./pkt, bez nazwy ustawy);
//  2. reszta zapytania (slowa kluczowe) sluzy do LOKALNEGO przeszeregowania puli
//     50 wynikow (dopasowanie rdzeni w tezie + zgodnosc podatku z sygnatura);
//  3. dlugie zapytanie bez przepisu -> usuwamy slowa funkcyjne (czy, przy, w...).
// ---------------------------------------------------------------------------

interface ActAlias {
    re: RegExp;
    full: string;
    tax?: "CIT" | "PIT" | "VAT";
}

// Kolejnosc ma znaczenie: pelne nazwy przed skrotami.
const ACT_ALIASES: ActAlias[] = [
    {
        re: /\b(?:ustaw[ayieę]\s+)?o\s+podatku\s+dochodowym\s+od\s+osób\s+prawnych\b|\b(?:ustaw[ayieę]\s+o\s+CIT|u\.?\s?p\.?\s?d\.?\s?o\.?\s?p\.?|updop)(?![\p{L}])/iu,
        full: "ustawy o podatku dochodowym od osób prawnych",
        tax: "CIT",
    },
    {
        re: /\b(?:ustaw[ayieę]\s+)?o\s+podatku\s+dochodowym\s+od\s+osób\s+fizycznych\b|\b(?:ustaw[ayieę]\s+o\s+PIT|u\.?\s?p\.?\s?d\.?\s?o\.?\s?f\.?|updof)(?![\p{L}])/iu,
        full: "ustawy o podatku dochodowym od osób fizycznych",
        tax: "PIT",
    },
    {
        re: /\b(?:ustaw[ayieę]\s+)?o\s+podatku\s+od\s+towarów\s+i\s+usług\b|\b(?:ustaw[ayieę]\s+o\s+VAT|u\.?\s?p\.?\s?t\.?\s?u\.?|uptu)(?![\p{L}])/iu,
        full: "ustawy o podatku od towarów i usług",
        tax: "VAT",
    },
    {
        re: /\b(?:ustaw[ayieę]\s+)?o\s+podatku\s+od\s+czynności\s+cywilnoprawnych\b|\bustaw[ayieę]\s+o\s+PCC(?![\p{L}])/iu,
        full: "ustawy o podatku od czynności cywilnoprawnych",
    },
    {
        re: /\bOrdynacj[aiię]\s+podatkow\w*|\bO\.p\.(?![\p{L}])/iu,
        full: "Ordynacji podatkowej",
    },
];

// Kod podatku w sygnaturze KIS: 0111-KDIB2-1.4010.583.2026.1.BJ -> 4010 = CIT.
const TAX_SIG_CODE: Record<string, string> = { CIT: "4010", PIT: "4011", VAT: "4012" };

const ARTICLE_RE =
    /\bart\.?\s*(\d+[a-z]{0,3})((?:\s*ust\.?\s*\d+[a-z]{0,3})?(?:\s*pkt\.?\s*\d+[a-z]{0,3})?(?:\s*lit\.?\s*[a-z]\b)?)/iu;

const STOPWORDS = new Set(
    (
        "a albo ale bez by być byc co czy dla do gdy i ich jak jaka jaki jakie jakich jest " +
        "jeśli jesli już juz kiedy która które który ktora ktore ktory lub ma mają maja może moze " +
        "na nad nie o od oraz po pod przez przy się sie są sa ta tak te tego tej to tu w we z za " +
        "ze że ze żeby zeby czyli np też tez jako także takze kto mi mnie proszę prosze szukam " +
        "znajdź znajdz pokaż pokaz interpretacja interpretacje interpretacji indywidualna " +
        "indywidualne indywidualnych dotyczące dotyczace dotyczący dotyczacy dotyczy temat " +
        "sprawie zakresie kwestia kwestii art ust pkt lit ustawy ustawa ustawie"
    ).split(" "),
);

export interface RefinedQuery {
    original: string;
    mode: "article" | "phrase" | "keywords" | "raw";
    // kolejne warianty do wyslania (pierwszy z >= MIN_PHRASE_HITS wygrywa)
    candidates: { query: string; fullPhrase: boolean }[];
    article?: string;
    act?: string;
    tax?: "CIT" | "PIT" | "VAT";
    keywords: string[];
    notes: string[];
}

export const MIN_PHRASE_HITS = 3;

function words(s: string): string[] {
    return (s.match(/[\p{L}\p{N}][\p{L}\p{N}-]*%?/gu) ?? []).map((w) => w.toLowerCase());
}

// Rdzen do porownan w tezie (polska fleksja): "staranności" ~ "staranność".
export function stem(w: string): string {
    const l = w.toLowerCase();
    if (l.length <= 5) return l;
    return l.slice(0, Math.max(5, Math.min(6, l.length - 2)));
}

export function refineQuery(
    query: string,
    opts: { fullPhrase?: boolean; autoRefine?: boolean } = {},
): RefinedQuery {
    const original = query.trim();
    const raw = (fullPhrase: boolean): RefinedQuery => ({
        original,
        mode: "raw",
        candidates: [{ query: original, fullPhrase }],
        keywords: [...new Set(words(original).filter((w) => !STOPWORDS.has(w) && w.length > 2))],
        notes: [],
    });
    // Jawne fullPhrase=true albo autoRefine=false -> szanujemy zapytanie 1:1.
    if (opts.autoRefine === false || opts.fullPhrase === true) {
        return raw(opts.fullPhrase === true);
    }

    let rest = original;
    let act: ActAlias | undefined;
    let actMatch: RegExpExecArray | null = null;
    for (const a of ACT_ALIASES) {
        actMatch = a.re.exec(rest);
        if (actMatch) {
            act = a;
            break;
        }
    }
    let tax = act?.tax;
    if (!tax) {
        const t = rest.match(/(?<![\p{L}])(CIT|PIT|VAT)(?![\p{L}])/u);
        if (t) tax = t[1] as "CIT" | "PIT" | "VAT";
    }

    const am = ARTICLE_RE.exec(rest);
    if (am && opts.fullPhrase !== false) {
        const base = `art. ${am[1]}`;
        const sub = am[2]
            .replace(/\s*ust\.?\s*/i, " ust. ")
            .replace(/\s*pkt\.?\s*/i, " pkt ")
            .replace(/\s*lit\.?\s*/i, " lit. ")
            .replace(/\s+/g, " ")
            .trimEnd();
        const full = base + sub;
        const candidates: { query: string; fullPhrase: boolean }[] = [];
        if (act) {
            candidates.push({ query: `${full} ${act.full}`, fullPhrase: true });
            if (sub) candidates.push({ query: `${base} ${act.full}`, fullPhrase: true });
        }
        candidates.push({ query: full, fullPhrase: true });
        if (sub) candidates.push({ query: base, fullPhrase: true });
        // reszta zapytania -> slowa kluczowe do przeszeregowania
        rest = rest.replace(am[0], " ");
        if (actMatch) rest = rest.replace(actMatch[0], " ");
        const kw = [
            ...new Set(
                words(rest).filter(
                    (w) => !STOPWORDS.has(w) && w.length > 2 && !/^(cit|pit|vat)$/.test(w),
                ),
            ),
        ];
        const notes = [
            `wykryto przepis "${full}"${act ? ` (${act.full})` : ""} - szukam go jako DOKLADNEJ frazy` +
                (kw.length ? `; pozostale slowa (${kw.join(", ")}) sluza do przeszeregowania wynikow` : ""),
        ];
        if (!act) {
            notes.push(
                "nie podano ustawy - ten sam numer artykulu wystepuje w wielu ustawach; dopisz np. 'ustawy o CIT' / 'ustawy o VAT', aby zawezic",
            );
        }
        return {
            original,
            mode: "article",
            candidates,
            article: full,
            act: act?.full,
            tax,
            keywords: kw,
            notes,
        };
    }

    const all = words(original);
    const kw = [...new Set(all.filter((w) => !STOPWORDS.has(w) && w.length > 1))];
    if (all.length > 5 && kw.length > 0) {
        // Rozwiniecie skrotu ustawy nie ma tu sensu (to slowa, nie fraza) -
        // ale "CIT"/"VAT" zostaje jako slowo (KIS uzywa tych skrotow w tezach).
        const q = kw.slice(0, 8).join(" ");
        return {
            original,
            mode: "keywords",
            candidates: [{ query: q, fullPhrase: false }],
            tax,
            keywords: kw.filter((w) => w.length > 2),
            notes: [
                `dlugie zapytanie skrocone do slow kluczowych: "${q}"` +
                    (kw.length > 8 ? ` (pominieto: ${kw.slice(8).join(", ")})` : ""),
            ],
        };
    }
    // Krotkie wielowyrazowe haslo ("ulga badawczo-rozwojowa", "należyta
    // staranność"): najpierw jako FRAZA. Zmierzone 2026-12-01: bez frazy
    // czolowka "ulga badawczo-rozwojowa" to zwolnienia CIT z 2010 r., z fraza -
    // same interpretacje o uldze B+R. Za malo trafien -> slowa niezaleznie.
    if (opts.fullPhrase !== false && all.length >= 2 && all.length <= 5 && kw.length >= 2) {
        return {
            original,
            mode: "phrase",
            candidates: [
                { query: original, fullPhrase: true },
                { query: original, fullPhrase: false },
            ],
            tax,
            keywords: kw.filter((w) => w.length > 2),
            notes: [`haslo szukane najpierw jako dokladna fraza (fullPhrase=false wylacza)`],
        };
    }
    // Pojedyncze slowo / krotkie zapytanie bez slow funkcyjnych: wysylamy 1:1,
    // ale z hybrydowym sortem "auto" i przeszeregowaniem (keywords niepuste).
    return {
        original,
        mode: "keywords",
        candidates: [{ query: original, fullPhrase: false }],
        tax,
        keywords: kw.filter((w) => w.length > 2),
        notes: [],
    };
}

// Slowa zbyt ogolne, by o czymkolwiek swiadczyly w tezie - nie licza sie do
// przeszeregowania (zostaja w zapytaniu).
const WEAK_RERANK = new Set(
    "skutki skutek skutkach skutków braku brak możliwość możliwości mozliwosc sytuacji przypadku przypadek sprawa kwestia zasady zasada".split(" "),
);

function rerankStems(keywords: string[]): string[] {
    const strong = keywords.filter((k) => !WEAK_RERANK.has(k));
    return (strong.length ? strong : keywords).map(stem);
}

// Lokalne przeszeregowanie: liczba rdzeni slow kluczowych w tezie, zgodnosc
// podatku z kodem sygnatury, potem data (nowsze wyzej). Stabilne.
export function rerankRows(rows: EurekaRow[], refined: RefinedQuery): EurekaRow[] {
    const stems = rerankStems(refined.keywords);
    const code = refined.tax ? TAX_SIG_CODE[refined.tax] : undefined;
    const scored = rows.map((row, i) => {
        const teza = (asText(row["TEZA"]) ?? "").toLowerCase();
        const sig = asText(row["SYG"]) ?? "";
        const hits = stems.filter((s) => teza.includes(s)).length;
        let score = hits * 2 + (stems.length > 1 && hits === stems.length ? 3 : 0);
        if (refined.article && teza.includes(refined.article.toLowerCase())) score += 1;
        if (code && sig.includes(`.${code}.`)) score += 1;
        return { row, i, score, date: trimDate(asText(row["DT_WYD"])) ?? "" };
    });
    scored.sort((a, b) => b.score - a.score || b.date.localeCompare(a.date) || a.i - b.i);
    return scored.map((s) => s.row);
}

// Udzial wynikow, ktorych teza zawiera choc jeden rdzen slowa kluczowego.
export function keywordCoverage(rows: EurekaRow[], keywords: string[]): number {
    if (rows.length === 0 || keywords.length === 0) return 1;
    const stems = rerankStems(keywords);
    const hit = rows.filter((r) => {
        const t = (asText(r["TEZA"]) ?? "").toLowerCase();
        return stems.some((s) => t.includes(s));
    }).length;
    return hit / rows.length;
}

export function weakResultsHint(rows: EurekaRow[], refined: RefinedQuery): string | null {
    if (refined.mode === "article" || rows.length < 3) return null;
    if (refined.keywords.length < 2) return null;
    const cov = keywordCoverage(rows, refined.keywords);
    if (cov >= 0.3) return null;
    const core = refined.keywords.slice(0, 2).join(" ");
    return (
        `[slabe wyniki] Tylko ${Math.round(cov * 100)}% tez zawiera ktorekolwiek ze slow ` +
        `kluczowych - ranking EUREKI dla zapytan opisowych bywa przypadkowy. Sprobuj: ` +
        `(1) fraza dokladna z 2-3 slow, np. search(query="${core}", fullPhrase=true); ` +
        `(2) jesli pytanie dotyczy przepisu - podaj go wprost ("art. 15d ustawy o CIT"); ` +
        `(3) suggest(phrase="${refined.keywords[0]}") po terminologie KIS; ` +
        `(4) sort="data_desc" + dateFrom, gdy liczy sie aktualne stanowisko.`
    );
}

// Gdy czolowka wynikow jest stara - podpowiedz dateFrom / data_desc.
export function recencyHint(rows: EurekaRow[], sort: string, now = new Date()): string | null {
    // sort: etykieta trybu; "auto (trafnosc + najnowsze)" juz miesza najnowsze.
    if (/data_desc|najnowsze/.test(sort) || rows.length < 3) return null;
    const years = rows
        .map((r) => Number((trimDate(asText(r["DT_WYD"])) ?? "").slice(0, 4)))
        .filter((y) => y > 1990)
        .sort((a, b) => a - b);
    if (years.length < 3) return null;
    const median = years[Math.floor(years.length / 2)];
    const cutoff = now.getFullYear() - 3;
    if (median >= cutoff) return null;
    return (
        `[aktualnosc] Wiekszosc pokazanych interpretacji pochodzi sprzed ${cutoff} r. ` +
        `(mediana: ${median}). Przepisy i stanowisko KIS mogly sie zmienic - dla aktualnej ` +
        `linii uzyj sort="data_desc" albo dateFrom="${cutoff}-01-01".`
    );
}

export interface SearchExtras {
    notes?: string[]; // co zrobil autoRefine (przed wynikami)
    hints?: string[]; // ostrzezenia o jakosci wynikow (po wynikach)
    effectiveQuery?: string;
    rerankedPool?: number;
}

export function formatSearchResults(
    headline: string,
    resp: SearchResponse,
    query?: string,
    extras: SearchExtras = {},
): string {
    const rows = resp.results ?? [];
    const noteLines = (extras.notes ?? []).map((n) => `[autoRefine] ${n}`);
    if (extras.effectiveQuery !== undefined && extras.effectiveQuery !== query) {
        noteLines.push(`[autoRefine] zapytanie wyslane do EUREKI: "${extras.effectiveQuery}"`);
    }
    if (noteLines.length) headline = headline + "\n" + noteLines.join("\n");
    if (rows.length === 0) {
        const hint = asciiTrapHint(query);
        return (
            headline +
            "\n\nBrak interpretacji indywidualnych dla podanych kryteriow." +
            (hint ? `\n\n${hint}` : "") +
            "\n\nPodpowiedzi: (1) uzyj 2-4 slow kluczowych zamiast calego zdania" +
            " - dluga frazy rozmywaja ranking; (2) sprawdz polskie znaki" +
            " diakrytyczne; (3) jesli uzyles fullPhrase=true, wylacz go;" +
            " (4) searchInContent=true ZAWEZA wyniki - sprobuj bez niego;" +
            " (5) sprobuj synonimu ('honorarium autorskie' vs '50% koszty uzyskania')."
        );
    }
    const total = resp.totalHits ?? rows.length;
    const lines = [headline];
    // totalHits jest MOCNO zawyzony: EUREKA dopasowuje rozmyto/po rdzeniach
    // (zmierzone: "aktor" = 14 322 trafien). Bez tego ostrzezenia model raportuje
    // te liczbe jako "tyle jest interpretacji w temacie", co jest nieprawda.
    lines.push(
        `Dopasowan wg EUREKI: ${total} (pokazano ${rows.length}, sortowanie: ${
            resp.sortMode ?? "trafnosc"
        }${
            extras.rerankedPool
                ? `, przeszeregowane lokalnie wg slow kluczowych w tezie w obrebie ${extras.rerankedPool} pierwszych dopasowan`
                : ""
        }).`,
    );
    if (total > 1000) {
        lines.push(
            `[uwaga] ${total} to liczba ROZMYTYCH dopasowan wyszukiwarki, nie liczba` +
                " interpretacji na temat - EUREKA dopasowuje po rdzeniach slow." +
                " NIE podawaj jej uzytkownikowi jako liczby trafnych interpretacji." +
                " Oceniaj trafnosc po tezach ponizej.",
        );
    }
    lines.push("");
    for (const row of rows) {
        const id = asText(row["ID_INFORMACJI"]) ?? "?";
        const sig = asText(row["SYG"]) ?? "brak_sygnatury";
        const date = trimDate(asText(row["DT_WYD"])) ?? "?";
        const author = asText(row["AUTOR"]) ?? "";
        const teza = asText(row["TEZA"]) ?? "";
        lines.push(`[${id}] ${sig}`);
        lines.push(
            `  Data wyd.: ${date}${author ? ` | Organ: ${author}` : ""}`,
        );
        if (teza) lines.push(`  Teza: ${teza.slice(0, 280)}`);
        lines.push(`  Link: ${DOC_UI_URL(id)}`);
        lines.push(`  (pelna tresc: get_interpretation id="${id}")`);
        lines.push("");
    }
    for (const h of extras.hints ?? []) lines.push(h, "");
    if (total > rows.length) {
        lines.push(
            `[Dalsze dopasowania: ${total - rows.length}. Zwieksz pageNumber, zaweź` +
                " kryteria/daty albo zadaj kilka WEZSZYCH zapytan zamiast jednego" +
                " szerokiego - to skuteczniejsze niz przewijanie rankingu.]",
        );
    }
    return lines.join("\n");
}

// ---------------------------------------------------------------------------
// Nawigacja po tresci interpretacji
//
// Interpretacje KIS bywaja bardzo dlugie (90 tys. znakow to norma) i maja stala
// strukture: naglowek -> stan faktyczny -> pytanie -> stanowisko wnioskodawcy
// -> OCENA STANOWISKA + uzasadnienie organu -> pouczenie. Wartosc merytoryczna
// (dlaczego organ tak rozstrzygnal) siedzi w koncowce, wiec samo "pierwsze N
// znakow" jej NIGDY nie pokazuje. Stad: sekcje + offset, zeby model mogl
// skoczyc do uzasadnienia albo przewinac dokument dalej.
// ---------------------------------------------------------------------------

const TEXT_CHUNK_DEFAULT = 15000;
const TEXT_CHUNK_MAX = 50000;

export interface SectionHit {
    key: string;
    label: string;
    index: number;
}

// Kolejnosc = kolejnosc w dokumencie. Wzorce celowo waskie, zeby nie lapac
// tych samych slow uzytych w opisie wnioskodawcy (np. "uzasadnienie stanowiska
// Wnioskodawcy" nie jest uzasadnieniem ORGANU).
//
// KAZDA sekcja ma warianty dla DWOCH formatow, bo redakcja interpretacji
// zmienila sie ok. 2021 r., a baza siega 2003 r.:
//   NOWY (KIS)          : "Opis stanu faktycznego" / "Pytanie" /
//                         "Państwa stanowisko" / "Ocena stanowiska"
//   STARY (Izby Skarbowe): "UZASADNIENIE" (otwiera STAN FAKTYCZNY!) /
//                         "W związku z powyższym zadano" / "Zdaniem Wnioskodawcy" /
//                         "Na tle przedstawionego stanu faktycznego stwierdzam,
//                         co następuje" albo "W świetle obowiązującego stanu prawnego"
//
// UWAGA: samo "UZASADNIENIE" NIE moze byc kotwica sekcji 'uzasadnienie' - w starym
// formacie stoi na ~790. znaku i otwiera stan faktyczny, wiec skok trafialby
// w opis wnioskodawcy zamiast w wywod organu (odwrotnie do intencji).
const SECTION_PATTERNS: { key: string; label: string; re: RegExp }[] = [
    {
        key: "stan_faktyczny",
        label: "Opis stanu faktycznego / zdarzenia przyszlego",
        re: /Opis\s+(?:stanu faktycznego|zdarzenia przysz|zdarzen|stan[uw])|W przedmiotowym wniosku (?:zosta|przedstawiono)|przedstawiono następując\w+ (?:stan faktyczny|zdarzenie)/i,
    },
    {
        key: "pytanie",
        label: "Pytanie(-a) wnioskodawcy",
        re: /\bPytani[ae]\b|W związku z powyższym zadano/i,
    },
    {
        key: "stanowisko",
        label: "Stanowisko wnioskodawcy",
        re: /(?:Państwa stanowisko|Stanowisko Wnioskodawc\w+|Pana stanowisko|Pani stanowisko|Zdaniem Wnioskodawc\w+)/i,
    },
    {
        key: "uzasadnienie",
        label: "Ocena stanowiska + uzasadnienie organu",
        re: /(?:Ocena stanowiska|UZASADNIENIE interpretacji indywidualnej|W świetle obowiązującego stanu prawnego|Na tle przedstawionego stanu \w+[^.]{0,40}stwierdz\w+|stwierdzam?, co następuje)/i,
    },
    {
        key: "rozstrzygniecie",
        label: "Informacja o zakresie rozstrzygniecia",
        re: /Informacja o zakresie rozstrzygni|Interpretacja dotyczy (?:zaistniałego|stanu faktycznego|zdarzenia)/i,
    },
    {
        key: "pouczenie",
        label: "Pouczenie",
        re: /\bPouczenie\b|Stronie przysługuje prawo do wniesienia skargi/i,
    },
];

export const SECTION_KEYS = SECTION_PATTERNS.map((s) => s.key);

// Mapa dokumentu: gdzie zaczyna sie ktora sekcja. Model dostaje ja przy kazdym
// wywolaniu, wiec wie, o jaki fragment poprosic dalej.
//
// Skanujemy SEKWENCYJNIE (kazda sekcja szukana dopiero od konca poprzedniej),
// bo naglowek interpretacji powtarza slownictwo pozniejszych sekcji: formula
// otwierajaca "Pani stanowisko ... jest prawidlowe" stoi na ~80. znaku i bez
// wymuszenia kolejnosci przechwytywala kotwice sekcji 'stanowisko'.
// Sekcja nieznaleziona nie przesuwa kursora - brak jednej nie rozjezdza reszty.
//
// 'uzasadnienie' szukamy NAJPIERW i w calym tekscie, a dopiero potem sekcje
// wczesniejsze - wylacznie w tekscie PRZED ta kotwica. Powod: formula organu
// brzmi "W świetle obowiązującego stanu prawnego STANOWISKO WNIOSKODAWCY ...
// jest nieprawidłowe", wiec przy czysto sekwencyjnym skanie wzorzec 'stanowisko'
// zaczepial sie o slowa WEWNATRZ tej formuly i przesuwal kursor za kotwice
// uzasadnienia - ktore w efekcie przepadalo (zlapane na 0115-KDIT2-3.4010.388.2017.1.PS).
const PIVOT_KEY = "uzasadnienie";

export function findSections(text: string): SectionHit[] {
    const pivotIdx = SECTION_PATTERNS.findIndex((s) => s.key === PIVOT_KEY);
    const pivot = SECTION_PATTERNS[pivotIdx];
    const pm = pivot.re.exec(text);
    const pivotAt = pm ? pm.index : -1;

    const out: SectionHit[] = [];
    const scan = (
        patterns: typeof SECTION_PATTERNS,
        haystack: string,
        from: number,
        base: number,
    ) => {
        let cursor = from;
        for (const s of patterns) {
            const m = s.re.exec(haystack.slice(cursor));
            if (m && m.index >= 0) {
                const local = cursor + m.index;
                out.push({ key: s.key, label: s.label, index: base + local });
                cursor = local + m[0].length;
            }
        }
        return cursor;
    };

    // Sekcje przed uzasadnieniem - ograniczone do tekstu przed kotwica organu.
    const head = pivotAt >= 0 ? text.slice(0, pivotAt) : text;
    scan(SECTION_PATTERNS.slice(0, pivotIdx), head, 0, 0);

    if (pivotAt >= 0 && pm) {
        out.push({ key: pivot.key, label: pivot.label, index: pivotAt });
        const after = pivotAt + pm[0].length;
        scan(SECTION_PATTERNS.slice(pivotIdx + 1), text, after, 0);
    } else {
        scan(SECTION_PATTERNS.slice(pivotIdx + 1), text, 0, 0);
    }

    return out.sort((a, b) => a.index - b.index);
}

export interface TextView {
    section?: string;
    offset?: number;
    maxChars?: number;
}

export interface ContentSlice {
    text: string;
    start: number;
    end: number;
    total: number;
    limit: number;
    sections: SectionHit[];
    sectionUsed?: SectionHit;
    sectionMissing?: string;
    hasMore: boolean;
}

export function sliceContent(tresc: string, view: TextView = {}): ContentSlice {
    const total = tresc.length;
    const sections = findSections(tresc);
    const limit = Math.min(
        TEXT_CHUNK_MAX,
        Math.max(500, view.maxChars ?? TEXT_CHUNK_DEFAULT),
    );

    let base = 0;
    let sectionUsed: SectionHit | undefined;
    let sectionMissing: string | undefined;
    if (view.section) {
        const hit = sections.find((s) => s.key === view.section);
        if (hit) {
            base = hit.index;
            sectionUsed = hit;
        } else {
            sectionMissing = view.section; // brak sekcji -> od poczatku + ostrzezenie
        }
    }

    const start = Math.min(total, Math.max(0, base + (view.offset ?? 0)));
    const end = Math.min(total, start + limit);
    return {
        text: tresc.slice(start, end),
        start,
        end,
        total,
        limit,
        sections,
        sectionUsed,
        sectionMissing,
        hasMore: end < total,
    };
}

export function formatInterpretation(d: Interpretation, view: TextView = {}): string {
    const lines = [
        "=== INTERPRETACJA INDYWIDUALNA (KIS / EUREKA) ===",
        "",
        `Sygnatura : ${d.sygnatura ?? "?"}`,
        `ID        : ${d.id}`,
        `Rodzaj    : ${d.kategoria ?? "Interpretacja indywidualna"}`,
        `Data wyd. : ${d.dataWydania ?? "?"}`,
        `Data publ.: ${d.dataPublikacji ?? "?"}`,
    ];
    if (d.teza) lines.push("", `Teza: ${d.teza}`);
    lines.push("", `URL: ${DOC_UI_URL(d.id)}`);

    if (!d.tresc) return lines.join("\n");

    const s = sliceContent(d.tresc, view);

    if (s.sections.length > 0) {
        lines.push("", "--- Mapa dokumentu (znak poczatkowy sekcji) ---");
        for (const sec of s.sections) {
            lines.push(`  ${String(sec.index).padStart(7)}  [${sec.key}] ${sec.label}`);
        }
    }
    if (s.sectionMissing) {
        lines.push(
            "",
            `[uwaga] Nie znaleziono sekcji '${s.sectionMissing}' w tym dokumencie - ` +
                `pokazuje od poczatku. Dostepne sekcje: mapa powyzej.`,
        );
    }

    const where = s.sectionUsed
        ? ` | sekcja: [${s.sectionUsed.key}] ${s.sectionUsed.label}`
        : "";
    lines.push(
        "",
        `--- Tresc: znaki ${s.start}-${s.end} z ${s.total} lacznie${where} ---`,
        s.text,
    );

    if (s.hasMore) {
        lines.push(
            "",
            `[...] To FRAGMENT (${s.end - s.start} z ${s.total} znakow). Dalszy ciag: ` +
                `get_interpretation id="${d.id}" offset=${s.end}. ` +
                `Uzasadnienie organu: get_interpretation id="${d.id}" section="uzasadnienie". ` +
                `Calosc w przegladarce: ${DOC_UI_URL(d.id)}`,
        );
    }
    return lines.join("\n");
}

// ---------------------------------------------------------------------------
// Instructions
// ---------------------------------------------------------------------------

const INSTRUCTIONS = `Ten serwer MCP udostepnia polskie INTERPRETACJE INDYWIDUALNE prawa podatkowego wydawane przez Dyrektora Krajowej Informacji Skarbowej (KIS), przez publiczne API systemu EUREKA Ministerstwa Finansow (eureka.mf.gov.pl). To codzienny material doradcy podatkowego: ulga B+R, IP Box, VAT, CIT, PIT, podatek u zrodla, etc.

## Kolejnosc wywolan

### Szukanie po sygnaturze
1. \`search_by_signature\` - po sygnaturze KIS (np. "0115-KDST2-2.4011.218.2026.2.KK"). Najszybciej.

### Szerokie szukanie
2. \`search\` - po słowach kluczowych (query), z opcjonalnym zakresem dat (dateFrom/dateTo, YYYY-MM-DD), flagami searchInContent i fullPhrase (obie ZAWĘŻAJĄ) oraz sort (domyślnie "auto"). Zwraca listę z sygnaturą, organem, datą i tezą. Linie \`[autoRefine]\` mówią, jak zapytanie zostało przekształcone; \`[slabe wyniki]\` i \`[aktualnosc]\` - że trzeba je poprawić.
3. \`suggest\` - podpowiedzi fraz, gdy zapytanie jest niejednoznaczne.

## Jak pytać, żeby trafiać (recall i precyzja)

Wyszukiwarka EUREKI to Elasticsearch z rozmytym dopasowaniem po rdzeniach słów. Zmierzone zachowania, których musisz być świadomy:

- **PISZ Z POLSKIMI ZNAKAMI.** EUREKA NIE normalizuje diakrytyków. "podwyzszone koszty uzyskania" = **0 trafień**, "podwyższone koszty uzyskania" = **293 077**. To najczęstsza cicha przyczyna pustego wyniku. Zawsze: ą, ć, ę, ł, ń, ó, ś, ź, ż.
- **Pytasz o przepis? Podaj go wprost:** "art. 15d ustawy o CIT" (+ ewentualnie 1-2 słowa tematu). autoRefine szuka wtedy frazy "art. 15d ustawy o podatku dochodowym od osób prawnych" (zmierzone: 273 trafienia, wszystkie o art. 15d), a pozostałe słowa przeszeregowują wyniki. Zdanie opisowe z tym samym przepisem dawało w czołówce IP Box i faktury korygujące.
- **2-4 słowa kluczowe, nie całe zdanie.** Długie frazy rozmywają ranking ("aktor" 14 322 → "50% koszty uzyskania przychodu twórca aktor" 2 342, ale z gorszym dopasowaniem czołówki).
- **Kilka wąskich zapytań bije jedno szerokie.** Pytanie o 50% KUP dla aktorów: osobno "honorarium autorskie aktor", "prawa pokrewne artysty wykonawcy", "50% koszty uzyskania przychodów twórca". Terminologia KIS bywa inna niż potoczna - sprawdź warianty, zanim uznasz, że interpretacji nie ma.
- **Liczba dopasowań jest zawyżona.** "aktor" daje 14 322 dopasowań, co NIE znaczy 14 322 interpretacji o aktorach. Nigdy nie podawaj tej liczby użytkownikowi jako liczby trafnych interpretacji - oceniaj trafność po tezach.
- **Sortowanie: zostaw "auto".** Dla przepisu/frazy daje najnowsze pierwsze, dla opisu - trafność. \`sort="data_desc"\` przy zapytaniu opisowym (tysiące dopasowań) zwraca najnowsze, a nie trafne - łącz go z frazą albo dateFrom.
- **Aktualność:** stanowisko KIS i brzmienie przepisów się zmienia - gdy użytkownik pyta o obecną praktykę, dodaj \`dateFrom\` (np. ostatnie 2-3 lata).
- **searchInContent i fullPhrase zawężają**, nie poszerzają. Gdy masz za mało wyników - wyłącz je. Gdy za dużo szumu - włącz.
- **Zero wyników to zwykle wada zapytania, nie brak interpretacji.** Zanim odpowiesz "nie ma", spróbuj: diakrytyki, krótsze zapytanie, synonim, \`suggest\`.

### Tresc interpretacji
4. \`get_interpretation\` - po ID (z wynikow search) zwraca metadane, teze i FRAGMENT tresci (domyslnie 15000 znakow od poczatku) + mape sekcji z pozycjami znakowymi.

**KLUCZOWE: jedno wywolanie to nie caly dokument.** Interpretacje KIS maja czesto 50-100 tys. znakow i stala strukture: naglowek -> stan faktyczny -> pytanie -> stanowisko wnioskodawcy -> **ocena stanowiska i uzasadnienie organu** -> pouczenie. Uzasadnienie organu (czyli DLACZEGO organ tak rozstrzygnal - zwykle jedyne, co ma wartosc dla doradcy) lezy ok. 60-70% dlugosci dokumentu, wiec domyslny fragment od poczatku go NIE zawiera.

- Pytanie o argumentacje/uzasadnienie/podstawe rozstrzygniecia -> \`get_interpretation(id, section="uzasadnienie")\`, NIE samo \`get_interpretation(id)\`.
- Dalszy ciag fragmentu -> \`offset\` z wartoscia podana w komunikacie \`[...]\` (albo \`next_offset\` w structuredContent).
- Sam werdykt (prawidlowe/nieprawidlowe) jest w formule otwierajacej, wiec widac go od razu - ale NIE myl werdyktu z uzasadnieniem.
- Jesli cytujesz uzasadnienie, upewnij sie, ze faktycznie pobrales sekcje \`uzasadnienie\` - nie zgaduj argumentacji organu ze stanu faktycznego.

## Twarde ograniczenia

- **Zakres: tylko interpretacje indywidualne.** Nie obejmuje interpretacji ogolnych, objasnien podatkowych ani WIS.
- **Interpretacja chroni TYLKO wnioskodawce** i tylko w jego stanie faktycznym. Cytujac, zaznaczaj, ze to interpretacja w indywidualnej sprawie - nie zrodlo prawa i nie linia "orzecznicza" sensu stricto.
- **Nieoficjalne API** - throttling wbudowany, nie wysylaj burstow.
- **\`structuredContent.citations\`** zawsze: title, url (informacje/podglad/{id}), signature, date, doc_id.
- **Bez modyfikacji tresci** - integralna kopia z EUREKI.

## Iteracja po bledach

Tool zwraca \`isError: true\` + tekst z prefiksem \`[code]\`:
- \`missing_arg\` - brak wymaganego argumentu (id / signature / query).
- \`invalid_args\` - argument ma zły TYP wobec inputSchema (np. pageSize jako tekst), zła wartość enum (sort/section) albo zły format daty. Popraw wywołanie i powtórz - to błąd wywołania, nie źródła.
- \`not_found\` - brak dokumentu/wynikow. Sprobuj innego query lub searchInContent=true.
- \`upstream_error\` - blad EUREKI (HTTP/timeout). Retry raz przed surface do uzytkownika.
- \`api_changed\` - struktura odpowiedzi EUREKI odbiega od znanego kontraktu (MF przebudowalo nieoficjalne API). NIE ponawiaj - przekaz uzytkownikowi, ze konektor wymaga aktualizacji.

## Styl odpowiedzi

- Cytuj z sygnaturą i datą: "0115-KDST2-2.4011.218.2026.2.KK (interpretacja indywidualna, 2026-06-01)".
- NIE wymyślaj sygnatur - wszystko z \`structuredContent.citations\`.
- Cytuj wyłącznie fragmenty, które FAKTYCZNIE pobrałeś. Jeśli przywołujesz argumentację organu, najpierw pobierz \`section="uzasadnienie"\` - teza i werdykt nie wystarczą do zreferowania uzasadnienia.
- Rozróżniaj: teza (streszczenie redakcyjne), werdykt (prawidłowe/nieprawidłowe) i uzasadnienie (wywód organu). To trzy różne rzeczy.
- Powiedz użytkownikowi, na ilu interpretacjach opierasz wniosek i że przeszukanie nie jest wyczerpujące - EUREKA zwraca ranking, nie komplet.
- Dla zestawień sortuj chronologicznie i zaznaczaj rozbieżności w stanowisku organu.`;

// ---------------------------------------------------------------------------
// Definicje narzedzi
// ---------------------------------------------------------------------------

const READ_ONLY_ANNOTATIONS = {
    readOnlyHint: true,
    idempotentHint: true,
    destructiveHint: false,
    openWorldHint: true,
} as const;

const TOOLS = [
    {
        name: "search",
        annotations: READ_ONLY_ANNOTATIONS,
        description:
            "Przeszukuje polskie INTERPRETACJE INDYWIDUALNE (Dyrektor KIS) w systemie " +
            "EUREKA (eureka.mf.gov.pl). Material doradcy podatkowego: ulga B+R, IP Box, " +
            "VAT, CIT, PIT, WHT, etc. Zwraca liste z sygnatura (SYG), organem, data " +
            "wydania i teza. Pelna tresc -> get_interpretation. " +
            "JAK PYTAC: 2-4 slowa kluczowe z polskimi znakami albo przepis " +
            "('art. 15d ustawy o CIT'). Odwolanie do przepisu jest automatycznie " +
            "szukane jako dokladna fraza z pelna nazwa ustawy (CIT/PIT/VAT/Ordynacja), " +
            "a reszta slow przeszeregowuje wyniki; dlugie zdania sa skracane do slow " +
            "kluczowych (autoRefine=false wylacza). Domyslny sort 'auto': przepis -> " +
            "najnowsze pierwsze, opis -> trafnosc. Dla aktualnego stanowiska dodaj " +
            "dateFrom (np. ostatnie 2-3 lata).",
        inputSchema: {
            type: "object",
            properties: {
                query: {
                    type: "string",
                    description:
                        "Slowa kluczowe, np. 'ulga badawczo-rozwojowa koszty kwalifikowane' albo 'IP Box autorskie prawo'.",
                },
                dateFrom: {
                    type: "string",
                    description:
                        "Data wydania od (YYYY-MM-DD). Zalecane, gdy liczy sie aktualne " +
                        "stanowisko KIS (np. ostatnie 2-3 lata) - starsze interpretacje " +
                        "moga dotyczyc nieaktualnego brzmienia przepisu.",
                },
                dateTo: {
                    type: "string",
                    description: "Data wydania do (YYYY-MM-DD).",
                },
                searchInContent: {
                    type: "boolean",
                    description:
                        "true = wymagaj dopasowania w pelnej tresci. To ZAWEZA wyniki " +
                        "(zmierzone: 'Angola' 102 -> 37 trafien), wiec sluzy precyzji, " +
                        "NIE zwiekszaniu liczby wynikow. Domyslnie false.",
                },
                fullPhrase: {
                    type: "boolean",
                    description:
                        "true = cala fraza musi wystapic DOKLADNIE (zapytanie wysylane " +
                        "1:1, bez autoRefine). Mocno zaweza ('art. 22b': 120 tys. -> " +
                        "4 tys.). Przydatne do utartych zwrotow ('należyta staranność'). " +
                        "false = slowa niezaleznie, bez wyciagania przepisu jako frazy. " +
                        "Pominiete = auto (przepis -> fraza, reszta -> slowa).",
                },
                sort: {
                    type: "string",
                    enum: ["auto", "trafnosc", "data_desc", "data_asc"],
                    description:
                        "Kolejnosc wynikow. 'auto' (DOMYSLNE): zapytanie o przepis albo " +
                        "fraza dokladna -> 'data_desc' (waski, trafny zbior - liczy sie " +
                        "najnowsze stanowisko); zapytanie opisowe -> 'trafnosc'. " +
                        "'trafnosc' = ranking EUREKI (przy zapytaniu opisowym z " +
                        "tysiacami dopasowan 'data_desc' zwraca najswiezsze zamiast " +
                        "trafnych). 'data_desc' = najnowsze pierwsze; najlepiej z " +
                        "zawezonym zapytaniem lub dateFrom. 'data_asc' = najstarsze.",
                },
                autoRefine: {
                    type: "boolean",
                    description:
                        "Domyslnie true: wykrywa przepis ('art. 15d ust. 1 ustawy o CIT') " +
                        "i szuka go jako frazy z pelna nazwa ustawy, skraca dlugie zdania " +
                        "do slow kluczowych i przeszeregowuje pierwsze 50 dopasowan wg " +
                        "slow kluczowych w tezie. false = zapytanie wysylane 1:1.",
                },
                pageSize: {
                    type: "number",
                    description: "Liczba wynikow (1-50). Domyslnie 10.",
                    minimum: 1,
                    maximum: 50,
                },
                pageNumber: {
                    type: "number",
                    description: "Numer strony (od 1). Do paginacji.",
                    minimum: 1,
                },
            },
            required: ["query"],
        },
    },
    {
        name: "get_interpretation",
        annotations: READ_ONLY_ANNOTATIONS,
        description:
            "Pobiera interpretacje indywidualna po ID (z wynikow 'search'): metadane " +
            "(sygnatura, daty, teza) + FRAGMENT tresci. Interpretacje KIS bywaja bardzo " +
            "dlugie (90 tys. znakow to norma), wiec tresc zwracana jest porcjami po " +
            "15000 znakow - jedno wywolanie to NIE caly dokument. " +
            "UWAGA: uzasadnienie organu jest na KONCU dokumentu, wiec domyslny fragment " +
            "od poczatku go NIE zawiera - uzyj section='uzasadnienie'. " +
            "Kazda zwrotka zawiera mape sekcji z pozycjami znakowymi; dalsze partie " +
            "pobierz przez offset. Bledy: `missing_arg`, `not_found`, `api_changed`.",
        inputSchema: {
            type: "object",
            properties: {
                id: {
                    type: "string",
                    description:
                        "ID interpretacji (ID_INFORMACJI) z wynikow search, np. '694514'.",
                },
                section: {
                    type: "string",
                    enum: [
                        "stan_faktyczny",
                        "pytanie",
                        "stanowisko",
                        "uzasadnienie",
                        "rozstrzygniecie",
                        "pouczenie",
                    ],
                    description:
                        "Skok do sekcji dokumentu. NAJWAZNIEJSZE: 'uzasadnienie' = " +
                        "ocena stanowiska i argumentacja organu (to zwykle jedyne, " +
                        "czego szuka doradca; lezy ok. 60-70% dlugosci dokumentu, " +
                        "wiec bez tego parametru pozostaje poza zasiegiem). " +
                        "Bez tego parametru: od poczatku dokumentu.",
                },
                offset: {
                    type: "number",
                    description:
                        "Przesuniecie w znakach. Bez 'section' - od poczatku dokumentu; " +
                        "z 'section' - wzgledem poczatku tej sekcji. Do przewijania " +
                        "dlugich fragmentow (uzyj wartosci podanej w komunikacie [...]).",
                    minimum: 0,
                },
                maxChars: {
                    type: "number",
                    description:
                        "Ile znakow tresci zwrocic (500-50000). Domyslnie 15000. " +
                        "Zwiekszaj ostroznie - 50000 znakow to ok. 15 tys. tokenow.",
                    minimum: 500,
                    maximum: 50000,
                },
            },
            required: ["id"],
        },
    },
    {
        name: "search_by_signature",
        annotations: READ_ONLY_ANNOTATIONS,
        description:
            "Skrot: szuka interpretacji po sygnaturze KIS, np. " +
            "'0115-KDST2-2.4011.218.2026.2.KK' (wielkosc liter i spacje bez znaczenia; " +
            "dziala tez poczatek sygnatury). Gdy brak dokladnego dopasowania - szuka " +
            "sygnatury jako frazy i to oznacza.",
        inputSchema: {
            type: "object",
            properties: {
                signature: {
                    type: "string",
                    description:
                        "Sygnatura interpretacji KIS, np. '0115-KDST2-2.4011.218.2026.2.KK'.",
                },
            },
            required: ["signature"],
        },
    },
    {
        name: "suggest",
        annotations: READ_ONLY_ANNOTATIONS,
        description:
            "Podpowiedzi fraz (autocomplete) z EUREKI dla czesciowego zapytania - " +
            "pomaga doprecyzowac slowa kluczowe przed wlasciwym search.",
        inputSchema: {
            type: "object",
            properties: {
                phrase: {
                    type: "string",
                    description: "Czesciowa fraza, np. 'ulga na'.",
                },
            },
            required: ["phrase"],
        },
    },
] as const;

// ---------------------------------------------------------------------------
// Setup serwera MCP
// ---------------------------------------------------------------------------

type ErrorCode = "missing_arg" | "invalid_args" | "not_found" | "upstream_error" | "api_changed";

function errorResult(text: string, code: ErrorCode) {
    return {
        content: [{ type: "text" as const, text: `[${code}] ${text}` }],
        structuredContent: { error_code: code },
        isError: true,
    };
}

// --- Walidacja argumentow wobec ZADEKLAROWANEGO inputSchema ---------------
// (port z matematicsolutions/mcp-eureka v0.2.0, fix mcp-conformance
// `tools-call-invalid-args`). SDK waliduje tylko koperte zadania - pole
// `arguments` nie bylo sprawdzane wobec inputSchema. Zakres: TYPY + pola
// WYMAGANE. Brak wymaganego = `missing_arg` (jak dotad), zly typ = `invalid_args`.
// `enum` sprawdzaja handlery (sort, section). Nieznane pola przepuszczamy.
type JsonType = "string" | "number" | "integer" | "boolean" | "array" | "object";

function typeOk(v: unknown, t: JsonType): boolean {
    switch (t) {
        case "string":  return typeof v === "string";
        case "number":  return typeof v === "number" && Number.isFinite(v);
        case "integer": return typeof v === "number" && Number.isInteger(v);
        case "boolean": return typeof v === "boolean";
        case "array":   return Array.isArray(v);
        case "object":  return typeof v === "object" && v !== null && !Array.isArray(v);
        default:        return true;
    }
}

function describeType(v: unknown): string {
    if (Array.isArray(v)) return "array";
    if (v === null) return "null";
    return typeof v;
}

export function validateArgs(
    toolName: string,
    args: Record<string, unknown>,
): { msg: string; code: ErrorCode } | null {
    const tool = TOOLS.find((t) => t.name === toolName);
    if (!tool) return null;
    const schema = tool.inputSchema as unknown as {
        properties?: Record<string, { type?: string | string[] }>;
        required?: readonly string[];
    };
    for (const req of schema.required ?? []) {
        if (args[req] === undefined || args[req] === null) {
            return { msg: `parametr '${req}' jest wymagany.`, code: "missing_arg" };
        }
    }
    for (const [key, val] of Object.entries(args)) {
        if (val === undefined || val === null) continue;
        const spec = schema.properties?.[key];
        if (!spec || !spec.type) continue;
        const types = (Array.isArray(spec.type) ? spec.type : [spec.type]) as JsonType[];
        if (!types.some((t) => typeOk(val, t))) {
            return {
                msg: `parametr '${key}' ma byc typu ${types.join(" | ")}, dostano ${describeType(val)}.`,
                code: "invalid_args",
            };
        }
    }
    return null;
}

const server = new Server(
    { name: "mcp-eureka", version: "1.4.1" }, // sync z package.json "version"
    { capabilities: { tools: {} }, instructions: INSTRUCTIONS },
);

server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: TOOLS.map((t) => ({
        name: t.name,
        description: t.description,
        inputSchema: t.inputSchema,
        annotations: t.annotations,
    })),
}));

async function handleSearch(
    headline: string,
    params: SearchParams,
    extras: SearchExtras = {},
    respOverride?: SearchResponse,
) {
    const resp = respOverride ?? (await eurekaSearch(params));
    const drift = searchDriftError(resp);
    if (drift) return errorResult(`${drift}. ${API_CHANGED_HINT}`, "api_changed");
    resp.sortMode = resp.sortMode ?? params.sort ?? "trafnosc";
    const qWarn = asciiTrapHint(params.query);
    return {
        content: [
            {
                type: "text",
                text: formatSearchResults(headline, resp, params.query, extras),
            },
        ],
        structuredContent: {
            citations: (resp.results ?? []).map(rowCitation),
            total_hits: resp.totalHits ?? (resp.results ?? []).length,
            fuzzy_total: true, // totalHits = rozmyte dopasowania, nie trafne wyniki
            sort: resp.sortMode,
            ...(extras.effectiveQuery !== undefined && {
                effective_query: extras.effectiveQuery,
            }),
            ...(extras.notes?.length && { refinement: extras.notes }),
            ...(extras.hints?.length && { quality_hints: extras.hints }),
            ...(qWarn && { query_warning: qWarn }),
        },
    };
}

// search z autoRefine: wybor frazy przepisu (z luzowaniem), sort "auto",
// lokalne przeszeregowanie puli i ocena jakosci wynikow.
const RERANK_POOL = 50;

async function smartSearch(
    a: { query: string; sort?: SortParam; autoRefine?: boolean } & Omit<SearchParams, "query" | "sort">,
    headline: string,
) {
    const refined = refineQuery(a.query, {
        fullPhrase: a.fullPhrase,
        autoRefine: a.autoRefine,
    });
    const pageSize = Math.min(50, Math.max(1, a.pageSize ?? 10));
    const page = Math.max(1, a.pageNumber ?? 1);
    const sortParam: SortParam = a.sort ?? "auto";
    const canRerank = refined.mode !== "raw" && refined.keywords.length > 0 && page === 1;
    // "auto" na 1. stronie przy zapytaniu opisowym = HYBRYDA: pula 25 najtrafniejszych
    // (ranking EUREKI) + 25 najnowszych, scalona i przeszeregowana lokalnie po
    // slowach kluczowych w tezie. Ranking ES EUREKI faworyzuje stare (2010-2013)
    // dokumenty, a samo data_desc gubi starsze trafne - hybryda bierze oba.
    const hybrid = sortParam === "auto" && canRerank && refined.mode !== "article";

    const fetchOnce = (c: { query: string; fullPhrase: boolean }, sort: SortMode, size: number) =>
        eurekaSearch({ ...a, query: c.query, fullPhrase: c.fullPhrase, sort, pageSize: size, pageNumber: page });

    let resp: SearchResponse | undefined;
    let used = refined.candidates[0];
    let sortLabel = "";
    for (let i = 0; i < refined.candidates.length; i++) {
        const c = refined.candidates[i];
        used = c;
        if (hybrid) {
            const rel = await fetchOnce(c, "trafnosc", RERANK_POOL / 2);
            if (searchDriftError(rel)) { resp = rel; break; }
            const enough = (rel.totalHits ?? 0) >= MIN_PHRASE_HITS || i === refined.candidates.length - 1;
            if (!enough) {
                refined.notes.push(`fraza "${c.query}" dala ${rel.totalHits ?? 0} trafien - luzuje`);
                continue;
            }
            const rec = (rel.totalHits ?? 0) > RERANK_POOL / 2
                ? await fetchOnce(c, "data_desc", RERANK_POOL / 2)
                : { results: [] as EurekaRow[] };
            const seen = new Set<string>();
            const merged: EurekaRow[] = [];
            for (const r of [...(rel.results ?? []), ...(rec.results ?? [])]) {
                const id = asText(r["ID_INFORMACJI"]) ?? "";
                if (seen.has(id)) continue;
                seen.add(id);
                merged.push(r);
            }
            resp = { ...rel, results: merged };
            sortLabel = "auto (trafnosc + najnowsze)";
            break;
        }
        const sort = resolveSort(sortParam, refined.mode, c.fullPhrase && refined.mode === "article");
        const r = await fetchOnce(c, sort, canRerank ? RERANK_POOL : pageSize);
        resp = r;
        sortLabel = sortParam === "auto" ? `auto (${sort})` : sort;
        if (searchDriftError(r)) break;
        const last = i === refined.candidates.length - 1;
        if (last || (r.totalHits ?? 0) >= MIN_PHRASE_HITS) break;
        refined.notes.push(
            `fraza "${c.query}" dala ${r.totalHits ?? 0} trafien - luzuje do "${refined.candidates[i + 1].query}"`,
        );
    }
    resp = resp!;
    if (!searchDriftError(resp) && resp.results && canRerank) {
        resp.results = rerankRows(resp.results, refined).slice(0, pageSize);
    }
    const pool = canRerank ? RERANK_POOL : undefined;
    resp.sortMode = sortLabel;
    const rows = resp.results ?? [];
    const hints = [weakResultsHint(rows, refined), recencyHint(rows, sortLabel)].filter(
        (h): h is string => !!h,
    );
    const extras: SearchExtras = {
        notes: refined.notes,
        hints,
        effectiveQuery: used.query + (used.fullPhrase ? " [fraza]" : ""),
        rerankedPool: pool,
    };
    return handleSearch(
        headline,
        { ...a, query: a.query, fullPhrase: used.fullPhrase, sort: undefined },
        extras,
        resp,
    );
}

// Sygnatury KIS sa pisane wielkimi literami; uzytkownicy wklejaja je ze
// spacjami albo malymi literami - filtr SYG w EUREKA jest czuly na wielkosc liter.
export function normalizeSignature(sig: string): string {
    return sig.trim().replace(/\s+/g, "").toLocaleUpperCase("pl-PL");
}

// Claude Code (i niektore inne klienty MCP) pokazuja modelowi TYLKO structuredContent, gdy jest
// obecne - pelny tekst odpowiedzi (content[].text) wtedy ginie (zgloszone 2026-12-02: sklad zarzadu,
// tresc przepisu). Dlatego kazdy wynik z structuredContent dostaje w nim tez pole "text" z pelna trescia.
export function zPelnymTekstem<T>(wynik: T): T {
    const r = wynik as unknown as { content?: Array<{ type?: string; text?: string }>; structuredContent?: unknown };
    const sc = r?.structuredContent;
    if (!sc || typeof sc !== "object" || Array.isArray(sc) || !Array.isArray(r.content)) return wynik;
    const tekst = r.content.filter((c) => c?.type === "text" && typeof c.text === "string").map((c) => c.text).join("\n\n");
    if (!tekst) return wynik;
    const klucz = "text" in (sc as Record<string, unknown>) ? "tresc_pelna" : "text";
    r.structuredContent = { [klucz]: tekst, ...(sc as Record<string, unknown>) };
    return wynik;
}
{
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const zarejestruj = server.setRequestHandler.bind(server) as (...a: any[]) => unknown;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (server as any).setRequestHandler = (schema: unknown, handler: (...a: any[]) => unknown) =>
        zarejestruj(
            schema,
            schema === CallToolRequestSchema
                // eslint-disable-next-line @typescript-eslint/no-explicit-any
                ? async (...a: any[]) => zPelnymTekstem(await handler(...a))
                : handler,
        );
}

server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const { name, arguments: args } = request.params;
    const a = (args ?? {}) as Record<string, unknown>;
    const invalid = validateArgs(name, a);
    if (invalid) return errorResult(invalid.msg, invalid.code);

    try {
        switch (name) {
            case "search": {
                if (!a.query || typeof a.query !== "string" || !a.query.trim()) {
                    return errorResult("parametr 'query' jest wymagany.", "missing_arg");
                }
                if (a.sort !== undefined && !SORT_KEYS.includes(a.sort as SortParam)) {
                    return errorResult(
                        `parametr 'sort' musi byc jedna z wartosci: ${SORT_KEYS.join(", ")}.`,
                        "invalid_args",
                    );
                }
                for (const k of ["dateFrom", "dateTo"] as const) {
                    if (a[k] !== undefined && !/^\d{4}-\d{2}-\d{2}$/.test(String(a[k]))) {
                        return errorResult(
                            `parametr '${k}' musi miec format YYYY-MM-DD (dostano '${a[k]}').`,
                            "invalid_args",
                        );
                    }
                }
                const headline = `Wynik search(query="${a.query}", daty=${a.dateFrom ?? "*"}..${a.dateTo ?? "*"}, wTresci=${a.searchInContent === true}, calaFraza=${a.fullPhrase ?? "auto"}, sort=${a.sort ?? "auto"}):`;
                return await smartSearch(
                    {
                        query: a.query,
                        dateFrom: a.dateFrom as string | undefined,
                        dateTo: a.dateTo as string | undefined,
                        searchInContent: a.searchInContent as boolean | undefined,
                        fullPhrase: a.fullPhrase as boolean | undefined,
                        sort: a.sort as SortParam | undefined,
                        autoRefine: a.autoRefine as boolean | undefined,
                        pageSize: a.pageSize as number | undefined,
                        pageNumber: a.pageNumber as number | undefined,
                    },
                    headline,
                );
            }

            case "search_by_signature": {
                if (!a.signature || typeof a.signature !== "string" || !a.signature.trim()) {
                    return errorResult(
                        "parametr 'signature' jest wymagany.",
                        "missing_arg",
                    );
                }
                const sig = normalizeSignature(a.signature);
                const head = `Wynik search_by_signature(signature="${sig}"):`;
                const exact = await eurekaSearch({ signature: sig, pageSize: 10 });
                if (searchDriftError(exact) || (exact.results ?? []).length > 0) {
                    return await handleSearch(head, { signature: sig }, {}, exact);
                }
                // Brak dokladnego dopasowania: sygnatura jako fraza w wyszukiwarce
                // (lapie m.in. literowki w sufiksie i sygnatury cytowane w tezach).
                const loose = await eurekaSearch({
                    query: sig,
                    fullPhrase: true,
                    pageSize: 10,
                });
                return await handleSearch(
                    head,
                    { query: sig },
                    {
                        notes: [
                            `brak interpretacji o sygnaturze dokladnie "${sig}" - pokazuje wyniki wyszukiwania sygnatury jako frazy (sprawdz, czy to ta sama sprawa)`,
                        ],
                    },
                    loose,
                );
            }

            case "get_interpretation": {
                if (!a.id || typeof a.id !== "string") {
                    return errorResult("parametr 'id' jest wymagany.", "missing_arg");
                }
                const { safe, doc } = await eurekaGetDoc(a.id);
                const drift = detailDriftError(doc);
                if (drift) {
                    return errorResult(`${drift}. ${API_CHANGED_HINT}`, "api_changed");
                }
                const d = parseInterpretation(doc, safe);
                if (!d.sygnatura && !d.teza && !d.tresc) {
                    return errorResult(
                        `Brak interpretacji o ID '${a.id}' w EUREKA (albo to nie interpretacja indywidualna).`,
                        "not_found",
                    );
                }
                if (
                    a.section !== undefined &&
                    (typeof a.section !== "string" || !SECTION_KEYS.includes(a.section))
                ) {
                    return errorResult(
                        `parametr 'section' musi byc jedna z wartosci: ${SECTION_KEYS.join(", ")}.`,
                        "invalid_args",
                    );
                }
                const view: TextView = {
                    section: typeof a.section === "string" ? a.section : undefined,
                    offset: typeof a.offset === "number" ? a.offset : undefined,
                    maxChars: typeof a.maxChars === "number" ? a.maxChars : undefined,
                };
                const slice = d.tresc ? sliceContent(d.tresc, view) : undefined;
                // Tresc TAKZE w structuredContent: niektorzy klienci (m.in.
                // konektory claude.ai) pokazuja modelowi wylacznie
                // structuredContent - bez tego tresc ginela, mimo ze byla w
                // content[0].text (zaobserwowane live 2026-07-28).
                return {
                    content: [
                        { type: "text", text: formatInterpretation(d, view) },
                    ],
                    structuredContent: {
                        citations: [interpretationCitation(d)],
                        interpretation: {
                            id: d.id,
                            signature: d.sygnatura,
                            category: d.kategoria,
                            issue_date: d.dataWydania,
                            publication_date: d.dataPublikacji,
                            thesis: d.teza,
                            content_chunk: slice?.text,
                            content_range: slice
                                ? { start: slice.start, end: slice.end, total: slice.total }
                                : undefined,
                            content_total_chars: d.tresc?.length ?? 0,
                            has_more: slice?.hasMore ?? false,
                            next_offset: slice?.hasMore ? slice.end : undefined,
                            sections: slice?.sections,
                            url: DOC_UI_URL(d.id),
                        },
                    },
                };
            }

            case "suggest": {
                if (!a.phrase || typeof a.phrase !== "string") {
                    return errorResult(
                        "parametr 'phrase' jest wymagany.",
                        "missing_arg",
                    );
                }
                const raw = await eurekaSuggest(a.phrase);
                const sdrift = suggestDriftError(raw);
                if (sdrift) {
                    return errorResult(`${sdrift}. ${API_CHANGED_HINT}`, "api_changed");
                }
                const sugg = parseSuggestions(raw, a.phrase);
                const isArticle = ARTICLE_RE.test(a.phrase);
                const text =
                    sugg.length > 0
                        ? `Podpowiedzi dla "${a.phrase}":\n- ` + sugg.join("\n- ")
                        : `Brak podpowiedzi dla "${a.phrase}".` +
                          (isArticle
                              ? ` Autocomplete EUREKI nie podpowiada przepisow - uzyj search(query="${a.phrase} ustawy o ...") (przepis jest szukany jako fraza).`
                              : " Sprobuj krotszego poczatku frazy (1-2 slowa) z polskimi znakami.");
                return {
                    content: [{ type: "text", text }],
                    structuredContent: { suggestions: sugg },
                };
            }

            default:
                return errorResult(`Nieznane narzedzie: ${name}`, "missing_arg");
        }
    } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        if (/HTTP 404|not found/i.test(msg)) {
            return errorResult(`Nie znaleziono w EUREKA: ${msg}.`, "not_found");
        }
        return errorResult(
            `Blad komunikacji z EUREKA (eureka.mf.gov.pl): ${msg}. Sprobuj ponownie za chwile.`,
            "upstream_error",
        );
    }
});

// ---------------------------------------------------------------------------
// Start
// ---------------------------------------------------------------------------

async function main() {
    const transport = new StdioServerTransport();
    await server.connect(transport);
    process.stderr.write("mcp-eureka server started (stdio transport)\n");
}

// Start tylko przy bezposrednim uruchomieniu - testy importuja funkcje
// z tego modulu (parseInterpretation, *DriftError, formattery) bez stdio.
if (require.main === module) {
    main().catch((err) => {
        process.stderr.write(`Fatal error: ${err}\n`);
        process.exit(1);
    });
}
