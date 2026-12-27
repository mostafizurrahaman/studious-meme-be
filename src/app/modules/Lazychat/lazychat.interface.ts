export interface ILazychatImage {
  url: string;
}

export interface ILazychatPricing {
  regular_price: string;
  sale_prices: unknown[];
}

export interface ILazychatStockEntry {
  quantity: number;
  date: string;
  note: string;
}

export interface ILazychatProduct {
  id: string;
  title: string;
  slug: string;
  url: string;
  description: string;
  summary: string;
  published: boolean;
  is_draft: boolean;
  featured: boolean;
  purchasable: boolean;
  sku: string;
  brand: string;
  weight: string;
  tags: string[];
  note: string;
  categories: { id: string; title: string; slug: string }[];
  images: ILazychatImage[];
  attributes: unknown[];
  pricing: ILazychatPricing;
  inventory: { stock_status: boolean; stocks: ILazychatStockEntry[] };
  variations: unknown[];
  created_at: string;
  updated_at: string;
}
