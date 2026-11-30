import type {
  ScaleClientPayload,
  ScaleDefinition,
  ScaleQualityCheckResult,
  ScaleScoreItem,
  ScaleSummary,
} from '../../src/domain/scales.ts';
import { BIG5_IPIP50_SCALE } from './big5-ipip50.ts';

const BUILTIN_SCALES_LIST: ScaleDefinition[] = [
  BIG5_IPIP50_SCALE,
  // 后续接入团队自研优化版量表（替代 VIA / 盖洛普 / MBTI）时直接在此注册
];

const SCALE_MAP = new Map<string, ScaleDefinition>(
  BUILTIN_SCALES_LIST.map((s) => [s.id, s]),
);

export function getScaleById(scaleId: string): ScaleDefinition | null {
  return SCALE_MAP.get(scaleId) || null;
}

export function listBuiltinScaleSummaries(): ScaleSummary[] {
  return BUILTIN_SCALES_LIST.map((s) => ({
    id: s.id,
    instrument: s.instrument,
    title: s.title,
    subtitle: s.subtitle,
    introCoachMessage: s.introCoachMessage,
    estimatedMinutes: s.estimatedMinutes,
    questionType: s.questionType,
    scoringMode: s.scoringMode,
    pageSize: s.pageSize,
    totalQuestions: s.questions.length,
    totalPages: Math.ceil(s.questions.length / s.pageSize),
    countsAsEvidence: s.countsAsEvidence,
    options: s.options,
  }));
}

export function getScaleClientPayload(scaleId: string): ScaleClientPayload | null {
  const s = getScaleById(scaleId);
  if (!s) return null;
  return {
    id: s.id,
    instrument: s.instrument,
    title: s.title,
    subtitle: s.subtitle,
    introCoachMessage: s.introCoachMessage,
    estimatedMinutes: s.estimatedMinutes,
    questionType: s.questionType,
    scoringMode: s.scoringMode,
    pageSize: s.pageSize,
    totalQuestions: s.questions.length,
    totalPages: Math.ceil(s.questions.length / s.pageSize),
    countsAsEvidence: s.countsAsEvidence,
    options: s.options,
    questions: s.questions.map((q) => ({
      id: q.id,
      order: q.order,
      text: q.text,
      ...(q.optionA ? { optionA: q.optionA } : {}),
      ...(q.optionB ? { optionB: q.optionB } : {}),
    })),
  };
}

export function runScaleQualityCheck(
  scale: ScaleDefinition,
  answers: Record<string, number | string>,
  elapsedSeconds?: number,
): ScaleQualityCheckResult {
  const total = scale.questions.length;
  if (total === 0) return { ok: true };

  // 1. 速度过快质检（50 题少于 25 秒，平均每题不足 0.5 秒）
  const minReasonableSeconds = Math.max(15, Math.floor(total * 0.5));
  if (typeof elapsedSeconds === 'number' && elapsedSeconds > 0 && elapsedSeconds < minReasonableSeconds) {
    return {
      ok: false,
      reason: 'too_fast',
      warning: `你只用了约 ${Math.round(elapsedSeconds)} 秒就答完了 ${total} 题，可能会影响准确度。要检查微调一下，还是直接按当前结果生成解读？`,
    };
  }

  // 2. 机械重复选择质检（超过 80% 题目选同一档位）
  if (scale.questionType === 'likert_5') {
    const freq = new Map<string, number>();
    for (const q of scale.questions) {
      const v = answers[q.id];
      if (v !== undefined && v !== null) {
        const key = String(v);
        freq.set(key, (freq.get(key) || 0) + 1);
      }
    }
    let maxVal = '';
    let maxCount = 0;
    for (const [k, cnt] of freq.entries()) {
      if (cnt > maxCount) {
        maxCount = cnt;
        maxVal = k;
      }
    }
    if (maxCount / total > 0.8) {
      const optLabel = scale.options.find((o) => String(o.value) === maxVal)?.label || maxVal;
      return {
        ok: false,
        reason: 'straightlining',
        warning: `有超过八成的题目都选了「${optLabel}」，这样各维度可能拉不开区分度。要翻回去微调几页，还是直接按当前选择生成解读？`,
      };
    }
  }

  return { ok: true };
}

export function scoreScaleAnswers(
  scale: ScaleDefinition,
  answers: Record<string, number | string>,
): ScaleScoreItem[] {
  const missing = scale.questions.filter(
    (q) => answers[q.id] === undefined || answers[q.id] === null || answers[q.id] === '',
  );
  if (missing.length > 0) {
    throw new Error(`还有 ${missing.length} 道题未作答，请完成全部题目后再提交`);
  }

  if (scale.scoringMode === 'dimension_score' && scale.questionType === 'likert_5') {
    const maxOpt = Math.max(...scale.options.map((o) => Number(o.value)));
    const minOpt = Math.min(...scale.options.map((o) => Number(o.value)));
    const reverseBase = maxOpt + minOpt; // 5 级量表为 6

    return scale.dimensions.map((dim) => {
      const items = scale.questions.filter((q) => q.dimension === dim.key);
      let sum = 0;
      for (const item of items) {
        const raw = Number(answers[item.id]);
        if (Number.isNaN(raw) || raw < minOpt || raw > maxOpt) {
          throw new Error(`题目 ${item.order} 的作答值无效`);
        }
        sum += item.reverse ? reverseBase - raw : raw;
      }
      const minSum = items.length * minOpt;
      const maxSum = items.length * maxOpt;
      const pct = maxSum > minSum ? Math.round(((sum - minSum) / (maxSum - minSum)) * 100) : 50;
      const clamped = Math.min(99, Math.max(1, pct));
      const highT = dim.highThreshold ?? 65;
      const lowT = dim.lowThreshold ?? 38;
      const level: '偏高' | '均衡' | '偏低' =
        clamped >= highT ? '偏高' : clamped <= lowT ? '偏低' : '均衡';
      const explanation =
        level === '偏高' ? dim.highExp : level === '偏低' ? dim.lowExp : dim.midExp;

      return {
        dimension: dim.name,
        score: clamped,
        explanation,
        level,
        rawMean: Number((sum / Math.max(1, items.length)).toFixed(2)),
      };
    });
  }

  // 预留给后续自研量表（top_k_rank / type_profile）的计分扩展点
  throw new Error(`暂未实现的计分模式: ${scale.scoringMode}`);
}
