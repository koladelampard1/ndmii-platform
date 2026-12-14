import nigeriaLocations from "@/lib/data/nigeria-locations.json";

// Geographic names: Open Admin Data, Nigeria Administrative Divisions Dataset (CC BY 4.0).
// https://github.com/open-admin-data/nigeria-administrative-divisions (data/all-lga.json, 2026-06-01)
export const STATE_LGAS: Record<string, string[]> = nigeriaLocations;
export const NIGERIAN_STATES = Object.keys(STATE_LGAS);

export const BUSINESS_TYPES = [
  "Sole Proprietorship",
  "Partnership",
  "Limited Liability Company",
  "Cooperative",
  "Association or Group",
  "Other",
];

export const BUSINESS_SECTORS = [
  "Agriculture",
  "Agro Processing",
  "Manufacturing",
  "Leather and Footwear",
  "Textiles and Apparel",
  "Food and Beverage",
  "Construction",
  "Wholesale and Retail Trade",
  "Transport and Logistics",
  "Information and Communication Technology",
  "Professional Services",
  "Education",
  "Healthcare",
  "Hospitality and Tourism",
  "Creative Industries",
  "Energy",
  "Mining and Solid Minerals",
  "Other Services",
];
