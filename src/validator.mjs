const MIN_INTENT_TAGS = 6;

const ALLOWED_PERSONA_TONES = new Set(['亲切顾问', '干练客服', '专业专家', '热情销售']);
const ALLOWED_PROACTIVE_LEVELS = new Set(['积极推进', '适度引导', '解答为主']);

function isPlainObject(v) {
  return Boolean(v) && typeof v === 'object' && !Array.isArray(v);
}

function extraKeys(obj, allowed) {
  return Object.keys(obj).filter((k) => !allowed.has(k)).sort();
}

function missingKeys(obj, required) {
  return [...required].filter((k) => !(k in obj)).sort();
}

/**
 * 对 agent_requirement_spec.json v1.0 执行 6 类 Schema + 3 项唯一性确定性校验，
 * 与云端 OutboundRequirementSpecValidator.java 保持 1:1 规则对齐。
 */
export function validateRequirementSpec(data) {
  const errs = [];
  if (!isPlainObject(data)) {
    return ['[$] 根节点必须是 JSON 对象'];
  }

  const topAllowed = new Set([
    'schemaVersion',
    'basicInfo',
    'businessRequirements',
    'callbackRequirements',
  ]);
  for (const extra of extraKeys(data, topAllowed)) {
    errs.push(`[${extra}] 非法额外字段（additionalProperties: false；附件不得写入本结构体）`);
  }
  for (const req of missingKeys(data, topAllowed)) {
    errs.push(`[${req}] 缺少必填顶层字段`);
  }

  if (data.schemaVersion !== '1.0') {
    errs.push('[schemaVersion] 必须固定为字符串 "1.0"');
  }

  // 1. basicInfo
  if ('basicInfo' in data) {
    const bi = data.basicInfo;
    if (!isPlainObject(bi)) {
      errs.push('[basicInfo] 必须为对象');
    } else {
      const biAllowed = new Set(['industry', 'sceneType', 'background', 'goal']);
      for (const extra of extraKeys(bi, biAllowed)) {
        errs.push(`[basicInfo.${extra}] 非法额外字段`);
      }
      for (const f of ['industry', 'sceneType', 'background', 'goal']) {
        if (typeof bi[f] !== 'string' || bi[f].trim() === '') {
          errs.push(`[basicInfo.${f}] 必须为非空字符串`);
        }
      }
      if (typeof bi.industry === 'string' && bi.industry.trim() === '其他') {
        errs.push('[basicInfo.industry] 严禁填字面量 "其他"，请填写具体中文行业名');
      }
      if (typeof bi.sceneType === 'string' && bi.sceneType.trim() === '其他') {
        errs.push('[basicInfo.sceneType] 严禁填字面量 "其他"，请填写具体中文场景名');
      }
      if (typeof bi.goal === 'string' && (bi.goal.includes('\n') || bi.goal.includes('\r'))) {
        errs.push('[basicInfo.goal] 包含换行符，必须为单行文本');
      }
    }
  }

  // 2. businessRequirements
  if ('businessRequirements' in data) {
    const br = data.businessRequirements;
    if (!isPlainObject(br)) {
      errs.push('[businessRequirements] 必须为对象');
    } else {
      const brAllowed = new Set(['flow', 'rulesAndSpecial', 'knowledge', 'expression']);
      for (const extra of extraKeys(br, brAllowed)) {
        errs.push(`[businessRequirements.${extra}] 非法额外字段`);
      }
      for (const f of ['flow', 'rulesAndSpecial']) {
        if (typeof br[f] !== 'string' || br[f].trim() === '') {
          errs.push(`[businessRequirements.${f}] 必须为非空字符串`);
        }
      }
      if (!('knowledge' in br) || typeof br.knowledge !== 'string') {
        errs.push('[businessRequirements.knowledge] 必须为字符串（无内容时输出 ""）');
      }

      const expr = br.expression;
      if (!isPlainObject(expr)) {
        errs.push('[businessRequirements.expression] 必须为对象');
      } else {
        const exAllowed = new Set(['personaTone', 'proactiveLevel', 'extraTone']);
        for (const extra of extraKeys(expr, exAllowed)) {
          errs.push(`[businessRequirements.expression.${extra}] 非法额外字段`);
        }
        if (typeof expr.personaTone !== 'string' || !ALLOWED_PERSONA_TONES.has(expr.personaTone)) {
          errs.push('[businessRequirements.expression.personaTone] 取值不在允许枚举内（可选：亲切顾问 / 干练客服 / 专业专家 / 热情销售）');
        }
        if (typeof expr.proactiveLevel !== 'string' || !ALLOWED_PROACTIVE_LEVELS.has(expr.proactiveLevel)) {
          errs.push('[businessRequirements.expression.proactiveLevel] 取值不在允许枚举内（可选：积极推进 / 适度引导 / 解答为主）');
        }
        if (!('extraTone' in expr) || typeof expr.extraTone !== 'string') {
          errs.push('[businessRequirements.expression.extraTone] 必须为字符串（无特殊要求时输出 ""）');
        }
      }
    }
  }

  // 3. callbackRequirements
  if ('callbackRequirements' in data) {
    const cr = data.callbackRequirements;
    if (!isPlainObject(cr)) {
      errs.push('[callbackRequirements] 必须为对象');
    } else {
      const crAllowed = new Set(['intentTags', 'presetVariables', 'extractVariables']);
      for (const extra of extraKeys(cr, crAllowed)) {
        errs.push(`[callbackRequirements.${extra}] 非法额外字段`);
      }

      const tags = cr.intentTags;
      if (!Array.isArray(tags) || tags.length < MIN_INTENT_TAGS) {
        const count = Array.isArray(tags) ? tags.length : 0;
        errs.push(`[callbackRequirements.intentTags] 当前仅 ${count} 项，至少需要 ${MIN_INTENT_TAGS} 项意向标签`);
      }
      if (Array.isArray(tags)) {
        const seenLabels = new Set();
        tags.forEach((it, idx) => {
          if (!isPlainObject(it)) {
            errs.push(`[callbackRequirements.intentTags[${idx}]] 必须为对象`);
            return;
          }
          for (const extra of extraKeys(it, new Set(['label', 'condition']))) {
            errs.push(`[callbackRequirements.intentTags[${idx}].${extra}] 非法额外字段`);
          }
          if (typeof it.label !== 'string' || it.label.trim() === '') {
            errs.push(`[callbackRequirements.intentTags[${idx}].label] 必须为非空字符串`);
          } else {
            const norm = it.label.trim();
            if (seenLabels.has(norm)) {
              errs.push(`[callbackRequirements.intentTags[${idx}].label] 重复意向名称：${norm}`);
            }
            seenLabels.add(norm);
          }
          if (typeof it.condition !== 'string' || it.condition.trim() === '') {
            errs.push(`[callbackRequirements.intentTags[${idx}].condition] 必须为非空字符串`);
          }
        });
      }

      const pvars = cr.presetVariables;
      if (!Array.isArray(pvars)) {
        errs.push('[callbackRequirements.presetVariables] 必须为数组（无需要时输出 []）');
      } else {
        const seenP = new Set();
        pvars.forEach((it, idx) => {
          if (!isPlainObject(it)) {
            errs.push(`[callbackRequirements.presetVariables[${idx}]] 必须为对象`);
            return;
          }
          for (const extra of extraKeys(it, new Set(['name', 'desc', 'example']))) {
            errs.push(`[callbackRequirements.presetVariables[${idx}].${extra}] 非法额外字段`);
          }
          for (const f of ['name', 'desc', 'example']) {
            if (typeof it[f] !== 'string' || it[f].trim() === '') {
              errs.push(`[callbackRequirements.presetVariables[${idx}].${f}] 必须为非空字符串`);
            }
          }
          if (typeof it.name === 'string' && it.name.trim() !== '') {
            if (/[${}]/.test(it.name)) {
              errs.push(`[callbackRequirements.presetVariables[${idx}].name] 禁止包含 $ 或 {} 符号：${it.name}`);
            }
            const norm = it.name.trim();
            if (seenP.has(norm)) {
              errs.push(`[callbackRequirements.presetVariables[${idx}].name] 重复预置变量名：${norm}`);
            }
            seenP.add(norm);
          }
        });
      }

      const evars = cr.extractVariables;
      if (!Array.isArray(evars)) {
        errs.push('[callbackRequirements.extractVariables] 必须为数组（无需要时输出 []）');
      } else {
        const seenE = new Set();
        evars.forEach((it, idx) => {
          if (!isPlainObject(it)) {
            errs.push(`[callbackRequirements.extractVariables[${idx}]] 必须为对象`);
            return;
          }
          for (const extra of extraKeys(it, new Set(['name', 'desc']))) {
            errs.push(`[callbackRequirements.extractVariables[${idx}].${extra}] 非法额外字段（禁止输出抽取方式或实时性字段）`);
          }
          for (const f of ['name', 'desc']) {
            if (typeof it[f] !== 'string' || it[f].trim() === '') {
              errs.push(`[callbackRequirements.extractVariables[${idx}].${f}] 必须为非空字符串`);
            }
          }
          if (typeof it.name === 'string' && it.name.trim() !== '') {
            const norm = it.name.trim();
            if (seenE.has(norm)) {
              errs.push(`[callbackRequirements.extractVariables[${idx}].name] 重复提取变量名：${norm}`);
            }
            seenE.add(norm);
          }
        });
      }
    }
  }

  return errs;
}
