/**
 * 轻量严格参数解析器，支持 --flag val、--flag=val、短选项 -m、布尔开关及重复项 --file。
 */
export function parseFlags(argv, schema = {}) {
  const booleans = new Set(schema.booleans || []);
  const strings = new Set(schema.strings || []);
  const multi = new Set(schema.multi || []);
  const aliases = schema.aliases || {};

  const values = {};
  for (const b of booleans) values[b] = false;
  for (const m of multi) values[m] = [];

  const positionals = [];

  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === '--') {
      positionals.push(...argv.slice(i + 1));
      break;
    }
    if (!token.startsWith('-') || token === '-') {
      positionals.push(token);
      continue;
    }

    let rawName;
    let inlineVal;
    const eqIdx = token.indexOf('=');
    if (token.startsWith('--')) {
      rawName = eqIdx !== -1 ? token.slice(2, eqIdx) : token.slice(2);
      inlineVal = eqIdx !== -1 ? token.slice(eqIdx + 1) : undefined;
    } else {
      rawName = eqIdx !== -1 ? token.slice(1, eqIdx) : token.slice(1);
      inlineVal = eqIdx !== -1 ? token.slice(eqIdx + 1) : undefined;
    }

    const name = aliases[rawName] || rawName;
    if (booleans.has(name)) {
      values[name] = inlineVal !== undefined ? inlineVal !== 'false' && inlineVal !== '0' : true;
      continue;
    }

    if (strings.has(name) || multi.has(name)) {
      let val = inlineVal;
      if (val === undefined) {
        if (i + 1 >= argv.length) {
          return { error: `参数 --${name} 缺少取值` };
        }
        i += 1;
        val = argv[i];
      }
      if (multi.has(name)) {
        values[name].push(val);
      } else {
        values[name] = val;
      }
      continue;
    }

    return { error: `不支持的参数选项：${token}` };
  }

  return { values, positionals, error: null };
}
