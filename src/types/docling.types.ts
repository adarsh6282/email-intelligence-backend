export interface DoclingBoundingBox {
  l: number;
  t: number;
  r: number;
  b: number;
  coord_origin: string;
}

export interface DoclingProvenance {
  page_no: number;
  bbox: DoclingBoundingBox;
  charspan?: number[];
}

export interface DoclingText {
  self_ref: string;
  label: string;
  text: string;
  orig?: string;
  prov: DoclingProvenance[];
}

export interface DoclingTable {
  self_ref: string;
  label: string;
  prov: DoclingProvenance[];

  data: {
    num_rows: number;
    num_cols: number;
    table_cells: unknown[];
    grid?: unknown[][];
  };
}

export interface DoclingDocument {
  texts: DoclingText[];
  tables: DoclingTable[];
  pictures: unknown[];
  pages: Record<string, unknown>;
  [key: string]: unknown;
}

export interface DoclingResponse {
  status: string;

  document: {
    md_content?: string;
    json_content: DoclingDocument;
  };

  processing_time: number;
  errors?: unknown[];
  timings?: Record<string, unknown>;
}