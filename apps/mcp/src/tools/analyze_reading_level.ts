// SPDX-License-Identifier: Apache-2.0

/**
 * analyze_reading_level — Flesch-Kincaid scoring per file or vault-wide.
 *
 * Arg shape ported verbatim from the OLD repo's
 * `~/Documents/GitHub/markview/apps/mcp/src/index.ts` impl. Returns the same
 * top-level fields the OLD MarkView UI consumed (`gradeLevel`, `readingEase`,
 * `avgSentenceLength`, `avgSyllablesPerWord`, `level`).
 *
 * Additions over the OLD impl (still backwards-compatible — extras are
 * additional keys on the JSON object, never replacements):
 *   - `syllableDensity`  : total syllables / total words across the corpus
 *                          slice (matches what the gift summary asks for).
 *   - `wordFrequency`    : top-100 most frequent non-stopword tokens with
 *                          counts. The OLD impl didn't surface this and the
 *                          chat agent uses it for "what does this doc lean
 *                          on?".
 *
 * Approval: auto (read-only).
 */
import * as fs from "node:fs";
import * as path from "node:path";
import type { ToolRegistry } from "../registry.ts";
import { PathPolicy, PathDeniedError } from "../path-allowlist.ts";
import {
  findMarkdownFiles,
  jsonResult,
  errorResult,
} from "./_shared.ts";

interface FleschScore {
  gradeLevel: number;
  readingEase: number;
  avgSentenceLength: number;
  avgSyllablesPerWord: number;
  totalWords: number;
  totalSentences: number;
  totalSyllables: number;
}

const STOPWORDS = new Set([
  "the", "a", "an", "and", "or", "but", "of", "in", "on", "at", "to", "for",
  "is", "it", "as", "by", "with", "this", "that", "these", "those", "be",
  "are", "was", "were", "been", "being", "have", "has", "had", "do", "does",
  "did", "will", "would", "could", "should", "may", "might", "must", "can",
  "from", "if", "into", "than", "then", "so", "not", "no", "yes", "up",
  "down", "out", "over", "under", "again", "further", "such", "only",
  "own", "same", "very", "just", "too", "also", "you", "we", "they",
  "i", "he", "she", "him", "her", "his", "hers", "its", "our", "their",
  "them", "us", "me", "my", "your", "yours", "ours", "theirs",
]);

/** Strip markdown so the score reflects prose, not syntax. */
function strip(text: string): string {
  return text
    .replace(/```[\s\S]*?```/g, "") // fenced code
    .replace(/`[^`]+`/g, "") // inline code
    .replace(/!\[[^\]]*\]\([^)]*\)/g, "") // images
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1") // inline links → text
    .replace(/\[\[([^\]|#]+)(?:#[^\]|]+)?(?:\|([^\]]+))?\]\]/g, (_m, slug, alias) => alias || slug)
    .replace(/^---[\s\S]*?\n---\n/m, "") // yaml frontmatter
    .replace(/[#*_>~`]/g, "")
    .replace(/[\[\]()]/g, "")
    .trim();
}

function countSyllables(word: string): number {
  // Heuristic ported from OLD impl. Lowercased, vowel groups counted, with
  // silent-e and trailing -es/-ed kicked out. Good enough for English prose.
  const clean = word.toLowerCase().replace(/[^a-z]/g, "");
  if (!clean) return 0;
  if (clean.length <= 2) return 1;
  let trimmed = clean.replace(/(?:[^laeiouy]es|ed|[^laeiouy]e)$/, "");
  trimmed = trimmed.replace(/^y/, "");
  const matches = trimmed.match(/[aeiouy]{1,2}/g);
  return matches ? Math.max(1, matches.length) : 1;
}

function fleschOver(text: string): FleschScore {
  const clean = strip(text);
  if (!clean) {
    return {
      gradeLevel: 0,
      readingEase: 0,
      avgSentenceLength: 0,
      avgSyllablesPerWord: 0,
      totalWords: 0,
      totalSentences: 0,
      totalSyllables: 0,
    };
  }
  const sentences = clean.split(/[.!?]+/).filter((s) => s.trim().length > 0);
  const words = clean.split(/\s+/).filter(Boolean);
  if (!words.length || !sentences.length) {
    return {
      gradeLevel: 0,
      readingEase: 0,
      avgSentenceLength: 0,
      avgSyllablesPerWord: 0,
      totalWords: words.length,
      totalSentences: sentences.length,
      totalSyllables: 0,
    };
  }
  const totalSyllables = words.reduce((acc, w) => acc + countSyllables(w), 0);
  const avgSentenceLength = words.length / sentences.length;
  const avgSyllablesPerWord = totalSyllables / words.length;
  const gradeLevel = 0.39 * avgSentenceLength + 11.8 * avgSyllablesPerWord - 15.59;
  const readingEase = 206.835 - 1.015 * avgSentenceLength - 84.6 * avgSyllablesPerWord;
  return {
    gradeLevel: round1(gradeLevel),
    readingEase: round1(readingEase),
    avgSentenceLength: round1(avgSentenceLength),
    avgSyllablesPerWord: round1(avgSyllablesPerWord),
    totalWords: words.length,
    totalSentences: sentences.length,
    totalSyllables,
  };
}

function levelFor(readingEase: number): string {
  if (readingEase >= 90) return "Very Easy (5th grade)";
  if (readingEase >= 80) return "Easy (6th grade)";
  if (readingEase >= 70) return "Fairly Easy (7th grade)";
  if (readingEase >= 60) return "Standard (8-9th grade)";
  if (readingEase >= 50) return "Fairly Difficult (10-12th grade)";
  if (readingEase >= 30) return "Difficult (College)";
  return "Very Difficult (Graduate)";
}

function topWords(text: string, n: number): Array<{ word: string; count: number }> {
  const clean = strip(text).toLowerCase();
  const counts = new Map<string, number>();
  for (const raw of clean.split(/[^a-z0-9'-]+/)) {
    const w = raw.replace(/^['-]+|['-]+$/g, "");
    if (!w || w.length < 3) continue;
    if (STOPWORDS.has(w)) continue;
    if (/^\d+$/.test(w)) continue;
    counts.set(w, (counts.get(w) ?? 0) + 1);
  }
  return Array.from(counts.entries())
    .sort((a, b) => b[1] - a[1])
    .slice(0, n)
    .map(([word, count]) => ({ word, count }));
}

function round1(n: number): number {
  return Math.round(n * 10) / 10;
}

export function register(registry: ToolRegistry, opts: { vaultPath: string; policy: PathPolicy }) {
  registry.register(
    "analyze_reading_level",
    {
      type: "object",
      properties: {
        path: {
          type: "string",
          description:
            "Optional relative path. When omitted, scores every markdown file in the vault.",
        },
      },
    },
    "Analyze readability via Flesch-Kincaid. Returns grade level, reading ease, avg sentence length, syllable density, and a top-100 word-frequency histogram. Pass `path` for one file or omit for vault-wide.",
    async (args) => {
      const filePath = typeof args.path === "string" ? args.path : undefined;
      const filesToScan: string[] = [];
      if (filePath) {
        let safe: string;
        try {
          safe = opts.policy.resolveSafe(filePath, opts.vaultPath);
        } catch (err) {
          if (err instanceof PathDeniedError) return errorResult(err.message);
          throw err;
        }
        if (!fs.existsSync(safe)) return errorResult(`File not found: ${filePath}`);
        filesToScan.push(safe);
      } else {
        filesToScan.push(...findMarkdownFiles(opts.vaultPath));
      }

      const docs: Array<Record<string, unknown>> = [];
      let totalWords = 0;
      let totalSentences = 0;
      let totalSyllables = 0;
      let totalEase = 0;
      let totalGrade = 0;

      // Aggregate text for the corpus-wide word-frequency histogram.
      const corpusBuf: string[] = [];

      for (const f of filesToScan) {
        let content: string;
        try {
          content = fs.readFileSync(f, "utf-8");
        } catch {
          continue;
        }
        corpusBuf.push(content);
        const score = fleschOver(content);
        totalWords += score.totalWords;
        totalSentences += score.totalSentences;
        totalSyllables += score.totalSyllables;
        totalEase += score.readingEase;
        totalGrade += score.gradeLevel;
        docs.push({
          file: path.relative(opts.vaultPath, f),
          gradeLevel: score.gradeLevel,
          readingEase: score.readingEase,
          avgSentenceLength: score.avgSentenceLength,
          avgSyllablesPerWord: score.avgSyllablesPerWord,
          totalWords: score.totalWords,
          totalSentences: score.totalSentences,
          totalSyllables: score.totalSyllables,
          level: levelFor(score.readingEase),
        });
      }

      // Single-doc shape — preserve OLD repo's flat structure for back-compat.
      if (filePath && docs.length === 1) {
        const single = docs[0]!;
        const wordFreq = topWords(corpusBuf[0] ?? "", 100);
        return jsonResult({
          ...single,
          syllableDensity: totalWords ? round1(totalSyllables / totalWords) : 0,
          wordFrequency: wordFreq,
        });
      }

      const n = docs.length || 1;
      const wordFreq = topWords(corpusBuf.join("\n\n"), 100);
      return jsonResult({
        totalFiles: docs.length,
        totalWords,
        totalSentences,
        totalSyllables,
        averageReadingEase: round1(totalEase / n),
        averageGradeLevel: round1(totalGrade / n),
        averageSentenceLength: totalSentences ? round1(totalWords / totalSentences) : 0,
        syllableDensity: totalWords ? round1(totalSyllables / totalWords) : 0,
        wordFrequency: wordFreq,
        documents: docs,
      });
    },
  );
}
