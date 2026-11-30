/**
 * @fileoverview Identifies the outer ORDER BY and strips an optional terminal SQL delimiter.
 * @module services/boj-canvas-sql
 */

import { validationError } from '@cyanheads/mcp-ts-core/errors';

const tokens =
  /--[^\r\n]*|\/\*|[eE]'(?:\\[\s\S]|''|[^'\\])*'|'(?:''|[^'])*'|"(?:""|[^"])*"|\$(?:[a-zA-Z_][a-zA-Z_0-9]*)?\$|[\p{L}_][\p{L}\p{N}_$]*|\s+|./guy;
const blockTokens = /\/\*|\*\//g;

/** Scan SQL structure for pagination. DuckDB's framework SQL gate separately validates both statements. */
export function analyzeBojCanvasSql(sql: string): { statement: string; ordered: boolean } {
  const scanner = new RegExp(tokens);
  let depth = 0;
  let previous = '';
  let first = '';
  let ordered = false;
  let end = sql.length;
  let valid = true;
  while (scanner.lastIndex < sql.length) {
    const match = scanner.exec(sql);
    if (!match) break;
    const token = match[0];
    if (/^\s/u.test(token) || token.startsWith('--')) continue;
    if (token === '/*') {
      const blocks = new RegExp(blockTokens);
      blocks.lastIndex = scanner.lastIndex;
      let nesting = 1;
      let block = blocks.exec(sql);
      while (block) {
        nesting += block[0] === '/*' ? 1 : -1;
        if (nesting === 0) break;
        block = blocks.exec(sql);
      }
      if (!block) {
        valid = false;
        break;
      }
      scanner.lastIndex = blocks.lastIndex;
      continue;
    }
    if (end !== sql.length) {
      valid = false;
      break;
    }
    first ||= token.toUpperCase();
    if (token.startsWith('$') && token.endsWith('$') && token.length > 1) {
      const closing = sql.indexOf(token, scanner.lastIndex);
      if (closing === -1) {
        valid = false;
        break;
      }
      scanner.lastIndex = closing + token.length;
    } else if (token === '(' || token === '[') {
      depth++;
    } else if (token === ')' || token === ']') {
      if (--depth < 0) break;
    } else if (token === ';') {
      if (depth !== 0) break;
      end = match.index;
    } else if (token === "'" || token === '"') {
      valid = false;
      break;
    } else if (depth === 0 && previous === 'ORDER' && token.toUpperCase() === 'BY') {
      ordered = true;
    }
    previous = depth === 0 ? token.toUpperCase() : '';
  }
  if (
    !valid ||
    scanner.lastIndex !== sql.length ||
    depth !== 0 ||
    (first !== 'SELECT' && first !== 'WITH')
  ) {
    throw validationError('Provide a single SELECT or WITH ... SELECT statement.', {
      reason: 'invalid_sql',
      recovery: { hint: 'Call boj_dataframe_describe to find staged table and column names.' },
    });
  }
  return { statement: sql.slice(0, end), ordered };
}
