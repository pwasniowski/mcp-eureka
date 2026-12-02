#!/usr/bin/env node
declare const SORT_MODES: {
    readonly trafnosc: undefined;
    readonly data_desc: "ID_INFORMACJI,DESC";
    readonly data_asc: "ID_INFORMACJI,ASC";
};
export type SortMode = keyof typeof SORT_MODES;
export type SortParam = SortMode | "auto";
export declare const SORT_KEYS: SortParam[];
export declare function resolveSort(sort: SortParam | undefined, mode: string, fullPhrase: boolean): SortMode;
/** Blad przejsciowy: timeout, zerwane polaczenie albo 502/503/504 EUREKI. */
export declare function bladPrzejsciowy(err: unknown): boolean;
export declare function stripHtml(s: string): string;
export declare function reflowText(text: string): string;
export declare function searchDriftError(resp: unknown): string | null;
export declare function detailDriftError(doc: unknown): string | null;
export declare function suggestDriftError(resp: unknown): string | null;
type EurekaRow = Record<string, string | string[]>;
interface SearchResponse {
    results?: EurekaRow[];
    totalHits?: number;
    elasticDocumentId?: string;
    sortMode?: string;
}
interface DocField {
    key: string;
    value: string | string[];
    dataType?: string;
}
interface DocResponse {
    id?: number;
    nazwa?: string;
    dokument?: {
        fields?: DocField[];
    };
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
export declare function parseInterpretation(doc: DocResponse, id: string): Interpretation;
interface SuggestResponse {
    results?: {
        suggestion: string;
    }[];
}
export declare function parseSuggestions(r: SuggestResponse, phrase?: string): string[];
interface Citation {
    title: string;
    url: string;
    snippet?: string;
    signature?: string;
    author?: string;
    date?: string;
    doc_id: string;
}
export declare function rowCitation(row: EurekaRow): Citation;
export declare function interpretationCitation(d: Interpretation): Citation;
export declare function asciiTrapHint(query?: string): string | null;
export interface RefinedQuery {
    original: string;
    mode: "article" | "phrase" | "keywords" | "raw";
    candidates: {
        query: string;
        fullPhrase: boolean;
    }[];
    article?: string;
    act?: string;
    tax?: "CIT" | "PIT" | "VAT";
    keywords: string[];
    notes: string[];
}
export declare const MIN_PHRASE_HITS = 3;
export declare function stem(w: string): string;
export declare function refineQuery(query: string, opts?: {
    fullPhrase?: boolean;
    autoRefine?: boolean;
}): RefinedQuery;
export declare function rerankRows(rows: EurekaRow[], refined: RefinedQuery): EurekaRow[];
export declare function keywordCoverage(rows: EurekaRow[], keywords: string[]): number;
export declare function weakResultsHint(rows: EurekaRow[], refined: RefinedQuery): string | null;
export declare function recencyHint(rows: EurekaRow[], sort: string, now?: Date): string | null;
export interface SearchExtras {
    notes?: string[];
    hints?: string[];
    effectiveQuery?: string;
    rerankedPool?: number;
}
export declare function formatSearchResults(headline: string, resp: SearchResponse, query?: string, extras?: SearchExtras): string;
export interface SectionHit {
    key: string;
    label: string;
    index: number;
}
export declare const SECTION_KEYS: string[];
export declare function findSections(text: string): SectionHit[];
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
export declare function sliceContent(tresc: string, view?: TextView): ContentSlice;
export declare function formatInterpretation(d: Interpretation, view?: TextView): string;
type ErrorCode = "missing_arg" | "invalid_args" | "not_found" | "upstream_error" | "api_changed";
export declare function validateArgs(toolName: string, args: Record<string, unknown>): {
    msg: string;
    code: ErrorCode;
} | null;
export declare function normalizeSignature(sig: string): string;
export declare function zPelnymTekstem<T>(wynik: T): T;
export {};
//# sourceMappingURL=index.d.ts.map