import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_WORDS_PATH = path.resolve(__dirname, "../data/classic_id.json");

function normalizePair(item, fallbackCategory = "Umum") {
  if (!item || typeof item !== "object") return null;
  const civilian = String(item.civilian ?? "").trim();
  const undercover = String(item.undercover ?? "").trim();
  if (!civilian || !undercover) return null;

  const category = String(item.category ?? fallbackCategory).trim() || "Umum";
  const id = String(item.id ?? `${category}:${civilian}:${undercover}`).trim();
  return { id, category, civilian, undercover };
}

export class WordBank {
  constructor(filePath = DEFAULT_WORDS_PATH) {
    const raw = JSON.parse(fs.readFileSync(filePath, "utf8"));
    this.byCategory = new Map();
    this.pairs = [];

    if (Array.isArray(raw?.pairs)) {
      for (const item of raw.pairs) {
        const pair = normalizePair(item);
        if (!pair) continue;
        this.pairs.push(pair);
        if (!this.byCategory.has(pair.category)) {
          this.byCategory.set(pair.category, []);
        }
        this.byCategory.get(pair.category).push(pair);
      }
    } else if (raw && typeof raw === "object") {
      for (const [cat, list] of Object.entries(raw)) {
        if (!Array.isArray(list)) continue;
        for (const item of list) {
          const pair = normalizePair(item, cat);
          if (!pair) continue;
          this.pairs.push(pair);
          if (!this.byCategory.has(pair.category)) {
            this.byCategory.set(pair.category, []);
          }
          this.byCategory.get(pair.category).push(pair);
        }
      }
    }

    if (this.pairs.length === 0) {
      throw new Error(`WordBank kosong di ${filePath}`);
    }
  }

  categories() {
    return ["Semua", ...this.byCategory.keys()];
  }

  pickPair(category, usedPairIds = []) {
    const trimmed = typeof category === "string" ? category.trim() : "";
    const poolAll =
      !trimmed || trimmed.toLowerCase() === "semua"
        ? this.pairs
        : (this.byCategory.get(trimmed) ?? this.pairs);

    const used = new Set(usedPairIds);
    const unused = poolAll.filter((item) => !used.has(item.id));
    const pool = unused.length > 0 ? unused : poolAll;

    const chosen = pool[Math.floor(Math.random() * pool.length)];
    return { ...chosen };
  }
}
