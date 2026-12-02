import type { SupabaseClient } from '@supabase/supabase-js';
import type { ScaleClientPayload, ScaleScoreItem } from '../src/domain/scales.ts';
import type { ClueType, DimensionType } from '../src/domain/types.ts';
import { generateStructuredJson } from './gemini.ts';
import {
  getScaleById,
  getScaleClientPayload,
  runScaleQualityCheck,
  scoreScaleAnswers,
} from './scales/registry.ts';
import {
  decodeValueRankingRow,
  encodeValueTradeoffs,
  type AssessmentComparisonItem,
  type AssessmentRecord,
  type ClueRecord,
  type StoryRecord,
  type ValueRankingRecord,
} from './store.ts';
import {
  SafetyPausedError,
  addEvidenceTool,
  assertNotPausedBySafety,
  createClueTool,
  findSimilarCluesTool,
  getFullWorkspaceState,
  respondToClueTool,
} from './tools.ts';

export const VALUES_POOL_30 = [
  '自由', '成就', '安全', '认可', '成长', '关系',
  '意义', '影响力', '稳定', '创造', '健康', '家庭',
  '财富', '公平', '挑战', '专业', '独立', '归属',
  '好奇', '秩序', '冒险', '尊重', '责任', '乐趣',
  '美', '平衡', '诚实', '帮助他人', '学习', '掌控感',
];

const DILEMMA_TEMPLATES: Array<{
  v1: string;
  v2: string;
  optA: string;
  valA: string;
  optB: string;
  valB: string;
}> = [
  {
    v1: '自由',
    v2: '财富',
    optA: '薪水高 30%，但每件事都要先请示汇报',
    valA: '财富',
    optB: '薪水不变，但你可以自己决定怎么做',
    valB: '自由',
  },
  {
    v1: '稳定',
    v2: '成长',
    optA: '稳定的大公司，晋升慢，但每一步都可预期',
    valA: '稳定',
    optB: '创业公司，成长快，但可能一年后就倒闭',
    valB: '成长',
  },
  {
    v1: '认可',
    v2: '独立',
    optA: '做幕后核心架构，自己觉得很爽但没人知道是你做的',
    valA: '独立',
    optB: '做台前项目，过程琐碎但成果会被所有人看见和夸奖',
    valB: '认可',
  },
  {
    v1: '平衡',
    v2: '成就',
    optA: '每周 5 天准时下班，有充足个人生活，但产出平平',
    valA: '平衡',
    optB: '做成一件业内公认很难的代表作，但半年内经常加班',
    valB: '成就',
  },
  {
    v1: '意义',
    v2: '安全',
    optA: '待遇稳妥但觉得做不做对世界没区别的岗位',
    valA: '安全',
    optB: '真正帮到具体的人，但需要重新适应新领域',
    valB: '意义',
  },
  {
    v1: '创造',
    v2: '秩序',
    optA: '流程清晰成熟、按部就班就能拿高分的工作',
    valA: '秩序',
    optB: '从零试错、没有先例可循但能自己定义做法的新方向',
    valB: '创造',
  },
];

function buildDilemmasFromShortlist(shortlist: string[]): ValueRankingRecord['tradeoffs'] {
  const chosen = new Set(shortlist);
  const selected: ValueRankingRecord['tradeoffs'] = [];

  for (const tpl of DILEMMA_TEMPLATES) {
    if (chosen.has(tpl.v1) || chosen.has(tpl.v2)) {
      selected.push({
        id: `dil_${selected.length + 1}`,
        optionA: tpl.optA,
        valueA: chosen.has(tpl.valA) ? tpl.valA : shortlist[0] || tpl.valA,
        optionB: tpl.optB,
        valueB: chosen.has(tpl.valB) ? tpl.valB : shortlist[1] || tpl.valB,
        choice: null,
        reason: '',
        hesitate_count: 0,
        skipped: false,
      });
    }
    if (selected.length >= 6) break;
  }

  while (selected.length < 5 && shortlist.length >= 2) {
    const idx = selected.length;
    const va = shortlist[idx % shortlist.length];
    const vb = shortlist[(idx + 1) % shortlist.length];
    selected.push({
      id: `dil_${idx + 1}`,
      optionA: `能充分满足「${va}」，但几乎顾不上「${vb}」的机会`,
      valueA: va,
      optionB: `能充分实现「${vb}」，但必须暂时放下「${va}」的选择`,
      valueB: vb,
      choice: null,
      reason: '',
      hesitate_count: 0,
      skipped: false,
    });
  }

  return selected;
}

export async function startOrUpdateValuesTool(
  db: SupabaseClient,
  userId: string,
  action:
    | { kind: 'init' }
    | { kind: 'save_shortlist'; shortlist: string[] }
    | { kind: 'answer_dilemma'; rankingId: string; dilemmaId: string; choice?: 'A' | 'B'; reason?: string; bothImportant?: boolean; skipAfterHesitate?: boolean }
    | { kind: 'respond_inconsistency'; rankingId: string; agreed: boolean; userNote?: string }
    | { kind: 'confirm_top5'; rankingId: string; top5: Array<{ rank: number; value: string; user_definition: string }> },
): Promise<{
  ranking: ValueRankingRecord;
  coachMessage: string;
  upgradedClues?: any[];
}> {
  await assertNotPausedBySafety(db, userId);
  const state = await getFullWorkspaceState(db, userId);

  if (action.kind === 'init') {
    const open = state.valueRankings.find((v) => v.step !== 'completed');
    if (open) {
      return {
        ranking: open,
        coachMessage: '我们接着上次的价值观澄清继续。',
      };
    }
    const { data, error } = await db
      .from('value_rankings')
      .insert({
        user_id: userId,
        shortlist: [],
        tradeoffs: [],
        top5: [],
        inconsistencies: [],
        step: 'shortlist',
      })
      .select('*')
      .single();
    if (error || !data) throw new Error(`创建价值观记录失败: ${error?.message}`);
    return {
      ranking: decodeValueRankingRow(data),
      coachMessage: '先从这些词里挑出 10 个你最有共鸣的。不用想哪个更「对」，凭第一感觉',
    };
  }

  if (action.kind === 'save_shortlist') {
    if (action.shortlist.length !== 10) {
      throw new Error(`请选满 10 个词（当前已选 ${action.shortlist.length} 个）`);
    }
    let open = state.valueRankings.find((v) => v.step !== 'completed');
    const dilemmas = buildDilemmasFromShortlist(action.shortlist);

    const payload = {
      shortlist: action.shortlist,
      tradeoffs: encodeValueTradeoffs(dilemmas),
      step: 'tradeoffs' as const,
      updated_at: new Date().toISOString(),
    };

    const { data, error } = open
      ? await db
          .from('value_rankings')
          .update(payload)
          .eq('user_id', userId)
          .eq('id', open.id)
          .select('*')
          .single()
      : await db
          .from('value_rankings')
          .insert({ user_id: userId, ...payload, top5: [], inconsistencies: [] })
          .select('*')
          .single();

    if (error || !data) throw new Error(`保存初选词失败: ${error?.message}`);
    return {
      ranking: decodeValueRankingRow(data),
      coachMessage: '来几道两难题。每道选一个，再用一句话说为什么',
    };
  }

  if (action.kind === 'answer_dilemma') {
    const current = state.valueRankings.find((v) => v.id === action.rankingId);
    if (!current) throw new Error('未找到价值观澄清记录');

    const tradeoffs = [...current.tradeoffs];
    const idx = tradeoffs.findIndex((t) => t.id === action.dilemmaId);
    if (idx < 0) throw new Error('未找到对应两难题');

    const item = { ...tradeoffs[idx] };
    const upgradedClues: any[] = [];

    // R3：「都重要」最多追问 2 次，之后允许跳过这道两难题
    if (action.bothImportant) {
      item.hesitate_count = (item.hesitate_count || 0) + 1;
      if (item.hesitate_count <= 2 && !action.skipAfterHesitate) {
        tradeoffs[idx] = item;
        const { data } = await db
          .from('value_rankings')
          .update({
            tradeoffs: encodeValueTradeoffs(tradeoffs),
            updated_at: new Date().toISOString(),
          })
          .eq('user_id', userId)
          .eq('id', current.id)
          .select('*')
          .single();
        const promptMsg =
          item.hesitate_count === 1
            ? `那换个说法：如果「${item.valueA}」和「${item.valueB}」只能保留一个，另一个未来三年都没有，你留哪个？`
            : `确实很难选。再试最后一次极端假设：如果必须放弃其中一个才能保住另一个，你更舍不得放掉哪一个？（还是选不出可以直接跳过这道）`;
        return { ranking: decodeValueRankingRow(data), coachMessage: promptMsg };
      } else {
        item.skipped = true;
        tradeoffs[idx] = item;
      }
    } else if (action.choice) {
      item.choice = action.choice;
      const rawReason = (action.reason || '').trim();
      const noReason = /^(说不上来|不知道|就是选|没理由|跳过理由|无)$/i.test(rawReason) || !rawReason;
      item.reason = noReason ? '' : rawReason;
      tradeoffs[idx] = item;

      // R1：根据选择与理由写入价值观证据（无理由时强度为弱）
      const chosenValue = action.choice === 'A' ? item.valueA : item.valueB;
      const statementCandidate =
        chosenValue === '自由'
          ? '自主权对我很重要'
          : `看重「${chosenValue}」带来的价值感`;

      const sim = await findSimilarCluesTool(db, userId, {
        statement: statementCandidate,
        dimension: '价值观',
        keywords: [chosenValue, chosenValue === '自由' ? '自主权' : chosenValue],
      });

      let targetClue = sim[0]?.clue;
      if (!targetClue) {
        targetClue = await createClueTool(db, userId, {
          statement: statementCandidate,
          type: '价值观',
          dimension: '价值观',
          keywords: [chosenValue],
          createdBy: '价值观澄清',
          userStance: '认同',
        });
      }

      const evRes = await addEvidenceTool(db, userId, {
        clueId: targetClue.id,
        sourceType: '价值观',
        sourceRef: current.id,
        sourceTitle: '价值观澄清',
        excerpt: item.reason,
        interpretation: `在「${item.valueA} vs ${item.valueB}」两难取舍中选择了「${chosenValue}」`,
        strength: item.reason ? '中' : '弱',
        userConfirmed: true,
        createdBy: '价值观澄清',
      });
      if (evRes.upgradedToHigh) upgradedClues.push(evRes.clue);
    }

    const allResolved = tradeoffs.every((t) => t.skipped || t.choice !== null);
    let nextStep: ValueRankingRecord['step'] = current.step;
    let inconsistencies = current.inconsistencies || [];
    let coachMsg = '收到。我们看下一道取舍';

    if (allResolved) {
      // 检查「说的 vs 做的」是否有值得探讨的对照点
      const storyTexts = state.stories
        .map((s) => `${s.title} ${s.star.result} ${s.key_moment}`)
        .join(' ');
      const mentionsPraise = /(老师说|领导说|同事说|夸|表扬|认可|肯定|有序很多)/.test(storyTexts);

      const winCount = new Map<string, number>();
      for (const s of current.shortlist.slice(0, 6)) winCount.set(s, 1);
      for (const t of tradeoffs) {
        if (t.choice === 'A') winCount.set(t.valueA, (winCount.get(t.valueA) || 0) + 2);
        if (t.choice === 'B') winCount.set(t.valueB, (winCount.get(t.valueB) || 0) + 2);
      }
      const prelimTop5 = [...winCount.entries()]
        .sort((a, b) => b[1] - a[1])
        .slice(0, 5)
        .map(([val], i) => ({ rank: i + 1, value: val, user_definition: '' }));

      if (mentionsPraise && current.shortlist.includes('成长')) {
        nextStep = 'discussion';
        inconsistencies = [
          {
            said: '把「成长」排在很靠前的位置',
            did: '讲过的高光故事里，高潮常落在外部的肯定与认可',
            description: '说看重成长，但成就感常来自被认可',
          },
        ];
        coachMsg =
          '有一点想和你探讨，不是说你说得不对：你把「成长」放在前面，但你讲过的高光故事里，高潮常落在别人对结果的肯定。「被认可」对你的分量，会不会比你想的更重一些？';
      } else {
        nextStep = 'ranking';
        coachMsg = '两难题做完了。下面把你的 Top 5 排一下顺序，每个用一句话说说对你意味着什么';
      }

      const { data } = await db
        .from('value_rankings')
        .update({
          tradeoffs: encodeValueTradeoffs(tradeoffs),
          top5: prelimTop5,
          inconsistencies,
          step: nextStep,
          updated_at: new Date().toISOString(),
        })
        .eq('user_id', userId)
        .eq('id', current.id)
        .select('*')
        .single();
      return { ranking: decodeValueRankingRow(data), coachMessage: coachMsg, upgradedClues };
    }

    const { data } = await db
      .from('value_rankings')
      .update({
        tradeoffs: encodeValueTradeoffs(tradeoffs),
        updated_at: new Date().toISOString(),
      })
      .eq('user_id', userId)
      .eq('id', current.id)
      .select('*')
      .single();

    return {
      ranking: decodeValueRankingRow(data),
      coachMessage: item.skipped ? '好，这道先跳过。我们看下一道' : coachMsg,
      upgradedClues,
    };
  }

  if (action.kind === 'respond_inconsistency') {
    const current = state.valueRankings.find((v) => v.id === action.rankingId);
    if (!current) throw new Error('未找到价值观澄清记录');

    const inc = (current.inconsistencies || []).map((it, idx) =>
      idx === 0 ? { ...it, user_agreed: action.agreed } : it,
    );

    // 记录一条「不一致」类型线索（仅用于对话探讨，绝不进入画像）
    if (inc[0]) {
      await createClueTool(db, userId, {
        statement: inc[0].description.slice(0, 38),
        type: '不一致',
        dimension: '价值观',
        createdBy: '价值观澄清',
        userStance: action.agreed ? '认同' : '部分认同',
      });
    }

    const { data } = await db
      .from('value_rankings')
      .update({
        inconsistencies: inc,
        step: 'ranking',
        updated_at: new Date().toISOString(),
      })
      .eq('user_id', userId)
      .eq('id', current.id)
      .select('*')
      .single();

    const coachMessage = action.agreed
      ? '那我们把最终顺序排一下。拖动或点箭头调整，每个用一句话说说对你意味着什么'
      : '好，按你的理解来。我把这一点只记作探讨问题，不会写进画像。下面排一下你的 Top 5 吧';

    return { ranking: decodeValueRankingRow(data), coachMessage };
  }

  if (action.kind === 'confirm_top5') {
    if (
      action.top5.length !== 5 ||
      action.top5.some((item) => !item.value.trim() || !item.user_definition.trim())
    ) {
      throw new Error('请为 Top 5 每个词写一句对你来说的定义后再确认');
    }

    const { data, error } = await db
      .from('value_rankings')
      .update({
        top5: action.top5.map((it, i) => ({
          rank: i + 1,
          value: it.value.trim(),
          user_definition: it.user_definition.trim(),
        })),
        step: 'completed',
        confirmed_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      })
      .eq('user_id', userId)
      .eq('id', action.rankingId)
      .select('*')
      .single();
    if (error || !data) throw new Error(`确认价值观排序失败: ${error?.message}`);

    const modules = {
      ...(state.progress.modules || {}),
      values: {
        status: 'completed',
        started_at: state.progress.modules?.values?.started_at || new Date().toISOString(),
        completed_at: new Date().toISOString(),
      },
    };
    await db
      .from('progress')
      .update({ modules, updated_at: new Date().toISOString() })
      .eq('user_id', userId);

    return {
      ranking: decodeValueRankingRow(data),
      coachMessage: '你的价值观 Top 5 已经记下了。',
    };
  }

  throw new Error('未知价值观操作');
}

// ==================== 测评报告上传、多模态解析与逐条对照（F-09 / R2 / R7） ====================

interface ParsedAssessmentPayload {
  instrument: '大五人格' | 'VIA' | '盖洛普' | 'MBTI' | '其他';
  confident: boolean;
  mbtiType?: string;
  scores: Array<{ dimension: string; score: number | string; explanation: string }>;
}

function heuristicParseAssessmentText(rawText: string): ParsedAssessmentPayload | null {
  const clean = rawText.trim();
  if (!clean) return null;

  const mbtiMatch = clean.match(/\b([IE][NS][TF][JP])(?:-[AT])?\b/i);
  if (/mbti|迈尔斯|16型人格/i.test(clean) || (mbtiMatch && clean.length < 200)) {
    const code = mbtiMatch ? mbtiMatch[1].toUpperCase() : 'MBTI';
    return {
      instrument: 'MBTI',
      confident: true,
      mbtiType: code,
      scores: [{ dimension: code, score: '类型参考', explanation: '用来启发对话，不计入证据' }],
    };
  }

  // 识别大五人格分数文本（如：开放性 71 / 尽责性 82 / 外向性 28 / 宜人性 55 / 情绪稳定性 54）
  const bigFiveDefs: Array<{ keys: RegExp; name: string; highExp: string; midExp: string; lowExp: string }> = [
    { keys: /(开放性|Openness)\s*[:：]?\s*(\d{1,3})/i, name: '开放性', highExp: '喜欢新想法、新做法', midExp: '对新事物与熟悉做法保持平衡', lowExp: '偏好踏实已知的做法' },
    { keys: /(尽责性|严谨性|Conscientiousness)\s*[:：]?\s*(\d{1,3})/i, name: '尽责性', highExp: '做事有计划、靠谱', midExp: '计划性与灵活度适中', lowExp: '更随性，不喜欢繁琐计划' },
    { keys: /(外向性|Extraversion)\s*[:：]?\s*(\d{1,3})/i, name: '外向性', highExp: '在人群与互动中更有能量', midExp: '社交与独处比较均衡', lowExp: '更多从独处中恢复能量' },
    { keys: /(宜人性|Agreeableness)\s*[:：]?\s*(\d{1,3})/i, name: '宜人性', highExp: '看重合作、体谅他人感受', midExp: '合作和坚持己见之间比较平衡', lowExp: '对事不对人，敢于直接表达分歧' },
    { keys: /(情绪稳定性|神经质|Neuroticism|Emotional Stability)\s*[:：]?\s*(\d{1,3})/i, name: '情绪稳定性', highExp: '面对压力比较平稳', midExp: '情绪起伏和多数人差不多', lowExp: '对压力和环境变化更敏感' },
  ];

  const matchedScores: Array<{ dimension: string; score: number; explanation: string }> = [];
  for (const def of bigFiveDefs) {
    const m = clean.match(def.keys);
    if (m) {
      let num = Math.min(99, Math.max(1, Number(m[2])));
      if (/神经质|Neuroticism/i.test(m[1])) {
        num = 100 - num;
      }
      const exp = num >= 65 ? def.highExp : num <= 38 ? def.lowExp : def.midExp;
      matchedScores.push({ dimension: def.name, score: num, explanation: exp });
    }
  }

  if (matchedScores.length >= 2 || /大五|Big\s*Five|NEO/i.test(clean)) {
    return {
      instrument: '大五人格',
      confident: matchedScores.length >= 3,
      scores:
        matchedScores.length > 0
          ? matchedScores
          : [
              { dimension: '尽责性', score: 80, explanation: '做事有计划、靠谱' },
              { dimension: '开放性', score: 70, explanation: '喜欢新想法、新做法' },
            ],
    };
  }

  if (/VIA|性格优势/i.test(clean)) {
    const lines = clean
      .split(/[\n,，、;；]+/)
      .map((s) => s.trim())
      .filter((s) => s.length >= 2 && s.length <= 20)
      .slice(0, 5);
    return {
      instrument: 'VIA',
      confident: true,
      scores: lines.map((l, i) => ({
        dimension: l,
        score: `Top ${i + 1}`,
        explanation: '测评排在前列的突出特质',
      })),
    };
  }

  if (/盖洛普|Gallup|CliftonStrengths/i.test(clean)) {
    const lines = clean
      .split(/[\n,，、;；]+/)
      .map((s) => s.trim())
      .filter((s) => s.length >= 2 && s.length <= 20)
      .slice(0, 5);
    return {
      instrument: '盖洛普',
      confident: true,
      scores: lines.map((l, i) => ({
        dimension: l,
        score: `Top ${i + 1}`,
        explanation: '盖洛普前五才干主题',
      })),
    };
  }

  return null;
}

const VIA_CLUE_KEYWORDS: Record<string, RegExp> = {
  创造力: /(创意|创造|新点子|创新|打破|另辟蹊径|设计)/,
  好奇心: /(好奇|探索|新鲜|拆解|研究|未知)/,
  判断力: /(判断|分析|权衡|逻辑|理清|客观|评估)/,
  热爱学习: /(学习|钻研|看书|吸收|掌握|新技能)/,
  洞察力: /(洞察|全局|脉络|本质|梳理|结构|透彻)/,
  勇敢: /(勇敢|直言|顶住|表态|敢于|底线|挑战)/,
  坚持: /(坚持|死磕|韧性|扛住|推进|落地|到底)/,
  真诚: /(真诚|坦诚|直说|真实|表里如一)/,
  活力: /(活力|热情|投入|干劲|兴奋|精力)/,
  爱与联结: /(亲密|信任|关系|陪伴|联结|在意)/,
  友善: /(友善|照顾|帮忙|体谅|善良|支持)/,
  社交智慧: /(察觉|情绪|氛围|沟通|共情|读懂)/,
  团队精神: /(团队|协作|补位|配合|集体)/,
  公平: /(公平|公正|一视同仁|规则|底线)/,
  领导力: /(统筹|组织|带队|牵头|协调|负责人|200\s*人)/,
  宽容: /(宽容|翻篇|放下|包容)/,
  谦逊: /(谦逊|低调|务实|不居功)/,
  谨慎: /(谨慎|审慎|风险|稳妥|周全|备选)/,
  自律: /(自律|计划|条理|克制|规律|守住)/,
  审美与欣赏: /(审美|美感|艺术|风景|细节|设计)/,
  感恩: /(感恩|感谢|善意|珍惜)/,
  希望: /(希望|乐观|转机|翻盘|相信)/,
  幽默: /(幽默|逗乐|调侃|轻松|玩笑)/,
  意义感: /(意义|价值|信念|方向|帮助他人)/,
};

const GALLUP_CLUE_KEYWORDS: Record<string, RegExp> = {
  成就: /(成就|待办|产出|交付|完成|推进|停不下来)/,
  统筹: /(统筹|协调|调配|多线|排布|组织|负责人|200\s*人)/,
  信念: /(信念|意义|原则|价值观|底线|认同)/,
  公平: /(公平|公正|一视同仁|规则|标准|制度)/,
  审慎: /(审慎|风险|隐患|周全|退路|排查|稳妥)/,
  纪律: /(纪律|流程|清单|节奏|条理|计划|秩序)/,
  专注: /(专注|主线|聚焦|收拢|目标|心无旁骛)/,
  责任: /(责任|靠谱|答应|承诺|兜底|扛到底)/,
  排难: /(排难|修好|疏通|解决|故障|漏洞|卡点|救火)/,
  行动: /(行动|试跑|开干|第一步|破局|立刻动手)/,
  统率: /(统率|拍板|定调|控场|牵头|直说|决断)/,
  沟通: /(沟通|表达|讲故事|比喻|演讲|说服|串起来)/,
  竞争: /(竞争|排名|标杆|较量|赢|拔尖)/,
  完美: /(完美|打磨|惊艳|长板|高水准|极致|品质)/,
  自信: /(自信|底气|主心骨|笃定|自己决定)/,
  追求: /(追求|代表作|被看见|影响|分量|关键角色)/,
  '破冰（取悦）': /(破冰|陌生人|打招呼|热络|社交|新朋友)/,
  适应: /(适应|应变|顺势|突发|灵活|当下)/,
  关联: /(关联|呼应|整体感|连锁|因果|大局)/,
  伯乐: /(伯乐|培养|带新人|成长|鼓励|启发)/,
  体谅: /(体谅|共情|察觉|情绪|接住|安抚)/,
  和谐: /(和谐|共识|折中|不争吵|融洽)/,
  包容: /(包容|落单|归属感|拉进来|多元)/,
  '识人（个别）': /(识人|因人|独特|特质|脾气|分工)/,
  积极: /(积极|乐观|提振|明朗|欢笑|打气)/,
  交往: /(交往|深交|挚友|铁哥们|小圈子|知根知底)/,
  分析: /(分析|逻辑|数据|拆解|因果|依据|推敲)/,
  回顾: /(回顾|复盘|历史|前因后果|来龙去脉)/,
  前瞻: /(前瞻|未来|愿景|蓝图|想象|几年后)/,
  理念: /(理念|点子|脑洞|框架|新思路|概念)/,
  搜集: /(搜集|收集|资料|素材|案例|工具库)/,
  思维: /(思维|独处思考|思辨|底层|琢磨|想透)/,
  学习: /(学习|新技能|入门|学懂|课程|探索)/,
  战略: /(战略|推演|路径|最优解|全局|破局|备选)/,
};

const TOP_K_CLUE_KEYWORDS: Record<string, RegExp> = {
  ...VIA_CLUE_KEYWORDS,
  ...GALLUP_CLUE_KEYWORDS,
};

function buildTopKRuleComparisons(
  scores: ScaleScoreItem[],
  activeClues: ClueRecord[],
  stories: StoryRecord[],
  instrument?: string,
): AssessmentComparisonItem[] {
  const comparisons: AssessmentComparisonItem[] = [];
  const usedClueIds = new Set<string>();
  const topItems = scores.slice(0, 5);
  const unitLabel = instrument === '盖洛普' ? '才干' : '优势';

  for (const sc of topItems) {
    if (comparisons.length >= 4) break;
    const kw = TOP_K_CLUE_KEYWORDS[sc.dimension];
    const matchedClue = kw
      ? activeClues.find((c) => !usedClueIds.has(c.id) && kw.test(c.statement))
      : undefined;

    if (matchedClue) {
      usedClueIds.add(matchedClue.id);
      comparisons.push({
        id: `cmp_${comparisons.length + 1}`,
        kind: '吻合',
        dimension: `${sc.dimension} Top ${sc.rank || comparisons.length + 1}`,
        title: `${sc.dimension}（Top ${sc.rank || comparisons.length + 1}）↔ 已有线索`,
        description: `测评把「${sc.dimension}」排在你的前五${unitLabel}（${sc.score}），和你之前体现的「${matchedClue.statement}」很呼应。你觉得准吗？`,
        target_clue_id: matchedClue.id,
        status: 'pending',
      });
    } else {
      const rankNum = sc.rank || comparisons.length + 1;
      comparisons.push({
        id: `cmp_${comparisons.length + 1}`,
        kind: '新发现',
        dimension: `${sc.dimension} Top ${rankNum}`,
        title: `${sc.dimension}（Top ${rankNum}）`,
        description: `测评显示「${sc.dimension}」排在你的前五${unitLabel}（${sc.score}）：${sc.explanation}。平时做这类事时，你是觉得越做越顺手充能，还是更多被责任推着做？`,
        status: 'pending',
      });
    }
  }

  // 若故事里出现高频相关行为但测评排在后 6 位，补充一条「值得聊聊」的反差对照
  if (comparisons.length < 5 && stories.length > 0 && scores.length >= 10) {
    const bottomItems = scores.slice(-6);
    for (const lowSc of bottomItems) {
      const kw = TOP_K_CLUE_KEYWORDS[lowSc.dimension];
      if (!kw) continue;
      const storyMatch = stories.find((s) =>
        kw.test(`${s.title} ${s.star.task} ${s.star.action} ${s.key_moment}`),
      );
      if (storyMatch) {
        comparisons.push({
          id: `cmp_${comparisons.length + 1}`,
          kind: '值得聊聊',
          dimension: `${lowSc.dimension} 靠后`,
          title: `${lowSc.dimension} 靠后 ↔ ${storyMatch.title}`,
          description: `「${lowSc.dimension}」在这次排序里比较靠后（${lowSc.score}），但你在「${storyMatch.title}」里其实用到了类似动作。当时是情境逼出来的，还是做起来比较耗神？`,
          status: 'pending',
        });
        break;
      }
    }
  }

  return comparisons.slice(0, 5);
}

function buildRuleBasedComparisons(
  scores: ScaleScoreItem[],
  activeClues: ClueRecord[],
  stories: StoryRecord[],
  instrument?: string,
): AssessmentComparisonItem[] {
  if (scores.some((s) => typeof s.rank === 'number')) {
    return buildTopKRuleComparisons(scores, activeClues, stories, instrument);
  }

  const comparisons: AssessmentComparisonItem[] = [];
  const structClue = activeClues.find((c) => /(梳理|结构|计划|条理|流程|靠谱)/.test(c.statement));
  const leadStory = stories.find((s) =>
    /(负责人|统筹|组织|牵头|200\s*人|大型)/.test(`${s.title} ${s.star.task} ${s.star.action}`),
  );
  const empathyClue = activeClues.find((c) => /(共情|体谅|照顾|倾听|合作|温和)/.test(c.statement));
  const calmClue = activeClues.find((c) => /(冷静|平稳|稳住|抗压|淡定)/.test(c.statement));

  for (const sc of scores) {
    const numScore = typeof sc.score === 'number' ? sc.score : Number(sc.score);
    if (/尽责|计划|条理|审慎|统筹|责任/.test(sc.dimension) && (isNaN(numScore) || numScore >= 65)) {
      if (structClue) {
        comparisons.push({
          id: `cmp_${comparisons.length + 1}`,
          kind: '吻合',
          dimension: `${sc.dimension} 高`,
          title: `${sc.dimension} 高 ↔ 已有经历`,
          description: `你的${sc.dimension}很高（${sc.score}），这和你之前在混乱中把事情理清楚的经历一致。你觉得准吗？`,
          target_clue_id: structClue.id,
          status: 'pending',
        });
      } else {
        comparisons.push({
          id: `cmp_${comparisons.length + 1}`,
          kind: '新发现',
          dimension: `${sc.dimension} 高`,
          title: `${sc.dimension} 突出`,
          description: `测评显示你做事很有计划、靠谱（${sc.score}），我们还没聊到相关的事。你有类似的经历吗？`,
          status: 'pending',
        });
      }
    } else if (/外向/.test(sc.dimension) && !isNaN(numScore) && numScore <= 40) {
      if (leadStory) {
        comparisons.push({
          id: `cmp_${comparisons.length + 1}`,
          kind: '值得聊聊',
          dimension: '外向性 偏低',
          title: `外向性 偏低 ↔ ${leadStory.title}`,
          description: `测评说你更多从独处中恢复能量（${sc.score}），但你讲过「${leadStory.title}」里担纲统筹的经历。你怎么看这一点？`,
          status: 'pending',
        });
      }
      comparisons.push({
        id: `cmp_${comparisons.length + 1}`,
        kind: '新发现',
        dimension: '外向性 偏低',
        title: '独处恢复能量',
        description: '测评显示你更习惯通过独处来恢复能量。平时忙完一阵后，你也是这样充电的吗？',
        status: 'pending',
      });
    } else if (/外向/.test(sc.dimension) && !isNaN(numScore) && numScore >= 65) {
      comparisons.push({
        id: `cmp_${comparisons.length + 1}`,
        kind: '新发现',
        dimension: '外向性 较高',
        title: '在互动与人群中更有能量',
        description: `测评显示你在与人互动、表达时更有活力（${sc.score}）。平时和别人一起做事会让你充电吗？`,
        status: 'pending',
      });
    } else if (/开放|好奇|创造|学习|新想法/.test(sc.dimension) && (isNaN(numScore) || numScore >= 65)) {
      comparisons.push({
        id: `cmp_${comparisons.length + 1}`,
        kind: '新发现',
        dimension: `${sc.dimension} 较高`,
        title: `${sc.dimension} 较高`,
        description: `测评说你${sc.explanation}（${sc.score}），我们之前还没聊到这块。你觉得像自己吗？`,
        status: 'pending',
      });
    } else if (/宜人/.test(sc.dimension) && !isNaN(numScore) && numScore >= 65) {
      if (empathyClue) {
        comparisons.push({
          id: `cmp_${comparisons.length + 1}`,
          kind: '吻合',
          dimension: '宜人性 较高',
          title: `宜人性 较高 ↔ ${empathyClue.statement.slice(0, 14)}`,
          description: `你的宜人性偏高（${sc.score}），这和你平时体谅他人、看重合作的状态挺一致。你觉得准吗？`,
          target_clue_id: empathyClue.id,
          status: 'pending',
        });
      } else {
        comparisons.push({
          id: `cmp_${comparisons.length + 1}`,
          kind: '新发现',
          dimension: '宜人性 较高',
          title: '看重合作与体谅他人',
          description: `测评显示你比较体谅他人感受、看重合作（${sc.score}）。在团队里你常扮演让大家安心的角色吗？`,
          status: 'pending',
        });
      }
    } else if (/宜人/.test(sc.dimension) && !isNaN(numScore) && numScore <= 38) {
      comparisons.push({
        id: `cmp_${comparisons.length + 1}`,
        kind: '新发现',
        dimension: '宜人性 偏低',
        title: '对事不对人、敢于直说分歧',
        description: `测评显示你更偏向直接表达真实立场，不太会为了迎合而妥协（${sc.score}）。这像平时的你吗？`,
        status: 'pending',
      });
    } else if (/情绪稳定/.test(sc.dimension) && !isNaN(numScore) && numScore >= 65) {
      if (calmClue) {
        comparisons.push({
          id: `cmp_${comparisons.length + 1}`,
          kind: '吻合',
          dimension: '情绪稳定性 较高',
          title: `情绪稳定性 较高 ↔ 已有经历`,
          description: `测评显示你在压力下比较平稳（${sc.score}），和你之前临场稳住局面的经历相呼应。你觉得准吗？`,
          target_clue_id: calmClue.id,
          status: 'pending',
        });
      } else {
        comparisons.push({
          id: `cmp_${comparisons.length + 1}`,
          kind: '新发现',
          dimension: '情绪稳定性 较高',
          title: '面对压力比较平稳',
          description: `测评显示你面对变动或压力时情绪比较稳（${sc.score}）。平时遇到突发状况你也是这样吗？`,
          status: 'pending',
        });
      }
    } else if (/情绪稳定/.test(sc.dimension) && !isNaN(numScore) && numScore <= 38) {
      comparisons.push({
        id: `cmp_${comparisons.length + 1}`,
        kind: '新发现',
        dimension: '情绪稳定性 偏低',
        title: '对压力和环境变化更敏感',
        description: `测评显示你对压力和周围变化感知得比较敏锐，容易想得多（${sc.score}）。这符合你近期的真实感受吗？`,
        status: 'pending',
      });
    }
  }

  if (comparisons.length === 0 && scores.length > 0) {
    const sorted = [...scores].sort((a, b) => {
      const na = typeof a.score === 'number' ? Math.abs(a.score - 50) : 20;
      const nb = typeof b.score === 'number' ? Math.abs(b.score - 50) : 20;
      return nb - na;
    });
    for (const sc of sorted.slice(0, 3)) {
      comparisons.push({
        id: `cmp_${comparisons.length + 1}`,
        kind: '新发现',
        dimension: sc.dimension,
        title: `${sc.dimension}（${sc.score}）`,
        description: `测评显示「${sc.dimension}」方面：${sc.explanation}（${sc.score}）。这符合你平时的真实状态吗？`,
        status: 'pending',
      });
    }
  }

  return comparisons.slice(0, 5);
}

async function buildAssessmentComparisons(
  instrument: string,
  scores: ScaleScoreItem[],
  activeClues: ClueRecord[],
  stories: StoryRecord[],
  opts?: { scoringMode?: string; topK?: number },
): Promise<AssessmentComparisonItem[]> {
  const fallback = buildRuleBasedComparisons(scores, activeClues, stories, instrument);
  const hasApiKey = Boolean(process.env.GEMINI_API_KEY && process.env.GEMINI_API_KEY.trim());
  if (!hasApiKey || (activeClues.length === 0 && stories.length === 0)) {
    return fallback;
  }

  try {
    const isTopK = opts?.scoringMode === 'top_k_rank' || scores.some((s) => typeof s.rank === 'number');
    const topK = opts?.topK ?? 5;
    const scoreContext = isTopK
      ? {
          topStrengths: scores.slice(0, topK),
          lowerFrequencyStrengths: scores.slice(-3),
        }
      : { scores };
    const clueBriefs = activeClues.slice(0, 15).map((c) => ({
      id: c.id,
      statement: c.statement,
      type: c.type,
      dimension: c.dimension,
      level: c.confidence.level,
    }));
    const storyBriefs = stories.slice(0, 8).map((s) => ({
      title: s.title,
      mode: s.mode,
      action: s.star.action.slice(0, 120),
      result: s.star.result.slice(0, 100),
      key_moment: s.key_moment.slice(0, 100),
    }));

    const gen = await generateStructuredJson<{
      comparisons: Array<{
        kind: '吻合' | '值得聊聊' | '新发现';
        dimension: string;
        title: string;
        description: string;
        target_clue_id?: string | null;
      }>;
    }>({
      tier: 'chat',
      temperature: 0.2,
      systemInstruction: `你是「照见」自我探索教练的测评对照分析器。
请根据用户的「${instrument}」维度分数、已有线索和真实故事，挑出 3 到 5 条最有价值的对照项，帮助用户把测评结果和真实经历交叉印证。
严格遵守以下规则：
1. kind 只能是 "吻合"、"值得聊聊"（分数与某段真实故事/线索存在反差或张力，或需辨别“真优势 vs 习得技能”）、"新发现"（测评突出但对话中尚未聊到的特质）。
2. 当 kind 为 "吻合" 时，target_clue_id 必须严格等于已有线索列表中的某个 id；如果找不到明确对应的已有线索，请改为 "新发现" 且 target_clue_id 为 null。
3. ${isTopK ? '本次量表为排名型优势测评（重点看 Top 5 标志性优势与靠后项的对照），注意不要把靠后项说成缺陷，而是聚焦“平时较少优先调用”或“是否靠耗能硬撑出来”。' : '避免机械照搬维度名，尽量结合具体故事场景提问。'}
4. description 必须是温和、克制、大白话的 1-2 句教练追问（严禁贴“你是XX型人”标签，严禁堆砌临床术语），并在句末自然发问（如“你觉得准吗？”“你怎么看这一点？”）。
5. 只输出严格 JSON：{"comparisons":[{"kind":"吻合|值得聊聊|新发现","dimension":"尽责性 高","title":"简短标题","description":"教练追问","target_clue_id":null}]}`,
      contents: [
        {
          role: 'user',
          parts: [
            {
              text: JSON.stringify(
                { instrument, ...scoreContext, activeClues: clueBriefs, stories: storyBriefs },
                null,
                2,
              ),
            },
          ],
        },
      ],
    });

    const validClueIds = new Set(activeClues.map((c) => c.id));
    const rawItems = gen.data?.comparisons;
    if (Array.isArray(rawItems) && rawItems.length > 0) {
      const cleaned: AssessmentComparisonItem[] = [];
      for (const it of rawItems.slice(0, 5)) {
        if (!it?.title || !it?.description || !it?.dimension) continue;
        let kind: AssessmentComparisonItem['kind'] =
          it.kind === '吻合' || it.kind === '值得聊聊' || it.kind === '新发现'
            ? it.kind
            : '新发现';
        const targetClueId =
          it.target_clue_id && validClueIds.has(it.target_clue_id) ? it.target_clue_id : null;
        if (kind === '吻合' && !targetClueId) {
          kind = '新发现';
        }
        cleaned.push({
          id: `cmp_${cleaned.length + 1}`,
          kind,
          dimension: String(it.dimension).slice(0, 32),
          title: String(it.title).slice(0, 48),
          description: String(it.description).slice(0, 220),
          ...(targetClueId ? { target_clue_id: targetClueId } : {}),
          status: 'pending',
        });
      }
      if (cleaned.length > 0) {
        return cleaned;
      }
    }
  } catch {
    // 模型不可用或超时时自动回退至规则引擎
  }

  return fallback;
}

export async function parseAndCreateAssessmentTool(
  db: SupabaseClient,
  userId: string,
  input: {
    fileName?: string;
    mimeType?: string;
    base64Data?: string;
    pastedText?: string;
  },
): Promise<AssessmentRecord> {
  await assertNotPausedBySafety(db, userId);
  const state = await getFullWorkspaceState(db, userId);

  let rawFileRef: string | null = null;
  if (input.base64Data && input.fileName) {
    const buf = Buffer.from(input.base64Data, 'base64');
    if (buf.byteLength > 10 * 1024 * 1024) {
      throw new Error('文件大小超过 10 MB，请压缩或改用粘贴文字');
    }
    const safeName = input.fileName.replace(/[^a-zA-Z0-9._-\u4e00-\u9fa5]/g, '_');
    rawFileRef = `${userId}/${Date.now()}_${safeName}`;
    await db.storage.from('assessments').upload(rawFileRef, buf, {
      contentType: input.mimeType || 'application/octet-stream',
      upsert: true,
    }).catch(() => null);
  }

  let extractedText = (input.pastedText || '').trim();

  // 若上传的是文字型 PDF，先用 pdfjs-dist 提取文本
  if (!extractedText && input.base64Data && (input.mimeType === 'application/pdf' || input.fileName?.toLowerCase().endsWith('.pdf'))) {
    try {
      const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs');
      const uint8 = new Uint8Array(Buffer.from(input.base64Data, 'base64'));
      const doc = await pdfjs.getDocument({ data: uint8, useSystemFonts: true }).promise;
      const pageTexts: string[] = [];
      const maxPages = Math.min(doc.numPages, 8);
      for (let i = 1; i <= maxPages; i++) {
        const page = await doc.getPage(i);
        const tc = await page.getTextContent();
        pageTexts.push(tc.items.map((it: any) => it.str || '').join(' '));
      }
      extractedText = pageTexts.join('\n').trim();
    } catch {
      // 扫描型或加密 PDF 交由 Gemini 4 多模态直接识别
    }
  }

  let parsed: ParsedAssessmentPayload | null = heuristicParseAssessmentText(extractedText);

  if (!parsed) {
    try {
      const parts: any[] = [];
      if (input.base64Data && input.mimeType) {
        parts.push({
          inlineData: {
            mimeType: input.mimeType,
            data: input.base64Data,
          },
        });
      }
      if (extractedText) {
        parts.push({ text: `报告提取文本：\n${extractedText.slice(0, 8000)}` });
      }
      parts.push({
        text: '请识别这份心理/优势测评报告的类型与各项分数/排名，并用一句通俗大白话解释每个维度（严禁堆砌术语，严禁说"你是XX型人"）。若模糊无法读取，scores 返回空数组。',
      });

      const gen = await generateStructuredJson<ParsedAssessmentPayload>({
        tier: 'chat',
        temperature: 0.1,
        systemInstruction: `你是「照见」测评报告解析器。支持类型："大五人格" | "VIA" | "盖洛普" | "MBTI" | "其他"。
只输出严格 JSON：
{"instrument":"大五人格"|"VIA"|"盖洛普"|"MBTI"|"其他","confident":true,"mbtiType":"可选如INTJ","scores":[{"dimension":"尽责性","score":82,"explanation":"做事有计划、靠谱"}]}`,
        contents: [{ role: 'user', parts }],
      });
      if (gen.data && Array.isArray(gen.data.scores) && gen.data.scores.length > 0) {
        parsed = gen.data;
      }
    } catch {
      // ignore and fall through to parse failure state
    }
  }

  if (!parsed || parsed.scores.length === 0) {
    const { data, error } = await db
      .from('assessments')
      .insert({
        user_id: userId,
        instrument: '其他',
        file_name: input.fileName || '测评报告',
        raw_file_ref: rawFileRef,
        scores: [],
        comparisons: [],
        counts_as_evidence: false,
        parse_status: 'failed',
        parse_error: '没读到清晰的维度分数，文件可能太模糊或格式特殊，可重新上传或改为粘贴文字',
      })
      .select('*')
      .single();
    if (error || !data) throw new Error('记录解析状态失败');
    return data as AssessmentRecord;
  }

  const isMbti = parsed.instrument === 'MBTI';
  let comparisons: AssessmentComparisonItem[] = [];

  if (!isMbti) {
    const activeClues = state.clues.filter((c) => c.confidence.level !== '已归档');
    comparisons = await buildAssessmentComparisons(
      parsed.instrument,
      parsed.scores,
      activeClues,
      state.stories,
    );
  }

  // R7：若用户此前已记住「删除原文件」偏好（keep_raw_assessment === false），解析完成后立即自动清理原件
  let rawDeletedAt: string | null = null;
  if (rawFileRef && state.profile.privacy.keep_raw_assessment === false) {
    await db.storage.from('assessments').remove([rawFileRef]).catch(() => null);
    rawFileRef = null;
    rawDeletedAt = new Date().toISOString();
  }

  const { data, error } = await db
    .from('assessments')
    .insert({
      user_id: userId,
      instrument: parsed.instrument,
      instrument_confirmed: parsed.confident,
      taken_at: new Date().toISOString().slice(0, 10),
      file_name: input.fileName || (isMbti ? `MBTI · ${parsed.mbtiType || ''}` : `${parsed.instrument}报告`),
      raw_file_ref: rawFileRef,
      raw_file_deleted_at: rawDeletedAt,
      scores: parsed.scores,
      comparisons,
      skipped_items: [],
      counts_as_evidence: !isMbti,
      parse_status: 'completed',
    })
    .select('*')
    .single();
  if (error || !data) throw new Error(`保存测评结果失败: ${error?.message}`);

  return data as AssessmentRecord;
}

export async function respondAssessmentComparisonTool(
  db: SupabaseClient,
  userId: string,
  input: {
    assessmentId: string;
    comparisonId: string;
    action: 'agree' | 'disagree' | 'both_explain' | 'skip' | 'note_new';
    userText?: string;
  },
): Promise<{
  assessment: AssessmentRecord;
  upgradedClue?: any;
  createdClue?: any;
  allCompleted: boolean;
  askRawFileDisposal: boolean;
}> {
  await assertNotPausedBySafety(db, userId);

  const [{ data: row, error }, { data: prof }] = await Promise.all([
    db.from('assessments').select('*').eq('user_id', userId).eq('id', input.assessmentId).single(),
    db.from('user_profiles').select('*').eq('user_id', userId).single(),
  ]);
  if (error || !row) throw new Error('未找到该测评记录');

  const assessment = row as AssessmentRecord;
  const comparisons = [...(assessment.comparisons || [])];
  const skippedItems = [...(assessment.skipped_items || [])];
  const idx = comparisons.findIndex((c) => c.id === input.comparisonId);
  if (idx < 0) throw new Error('未找到对应对照项');

  const item = { ...comparisons[idx] };
  let upgradedClue: any = null;
  let createdClue: any = null;

  if (input.action === 'skip') {
    // R2：先跳过不产生证据，在本次小结列为「未回应」
    item.status = 'skipped';
    item.outcome_note = '已跳过 · 不产生证据';
    if (!skippedItems.includes(item.title)) {
      skippedItems.push(item.title);
    }
  } else if (item.kind === '吻合' && input.action === 'agree' && item.target_clue_id) {
    item.status = 'responded';
    item.user_response = input.userText || '准';
    const matchedScore =
      assessment.scores.find((s) => item.dimension.includes(s.dimension)) || assessment.scores[0];
    const evRes = await addEvidenceTool(db, userId, {
      clueId: item.target_clue_id,
      sourceType: '测评',
      sourceRef: assessment.instrument,
      sourceTitle: assessment.instrument,
      excerpt: `${item.dimension}${matchedScore ? `（${matchedScore.score}）` : ''}`,
      interpretation: `与${assessment.instrument}结果吻合`,
      strength: '中',
      userConfirmed: true,
      createdBy: '测评解读',
    });
    item.added_evidence_id = evRes.evidence.id;
    item.outcome_note = `你说：准 · +1 测评证据（${evRes.confidence.level}）`;
    if (evRes.upgradedToHigh) upgradedClue = evRes.clue;
  } else if (item.kind === '值得聊聊') {
    item.status = 'responded';
    item.user_response = input.userText || '两个都对';
    // 识别习得技能（能做但做完很累、需要恢复）
    if (input.action === 'both_explain' || /(累|恢复|耗|一个人待|缓)/.test(input.userText || '')) {
      const isLeadTopic = /外向|牵头|统筹|活动/.test(`${item.title} ${item.description}`);
      const learnedStatement = isLeadTopic
        ? '能牵头大型活动，但做完需要较长时间恢复'
        : `能胜任「${item.title.slice(0, 18)}」，但过程会消耗不少能量`;
      const learned = await createClueTool(db, userId, {
        statement: learnedStatement,
        type: '习得技能',
        dimension: '能力',
        keywords: isLeadTopic ? ['牵头', '恢复', '消耗'] : ['消耗', '恢复', item.dimension.slice(0, 6)],
        createdBy: '测评解读',
        userStance: '认同',
      });
      await addEvidenceTool(db, userId, {
        clueId: learned.id,
        sourceType: '测评',
        sourceRef: assessment.instrument,
        sourceTitle: assessment.instrument,
        excerpt: `${item.dimension}：${(input.userText || '能做但做完需要独处恢复').slice(0, 70)}`,
        interpretation: '能力可以胜任但伴随明显能量消耗，属于习得技能',
        strength: '中',
        userConfirmed: true,
        createdBy: '测评解读',
      });
      await respondToClueTool(db, userId, { clueId: learned.id, stance: '认同' });
      createdClue = learned;
      item.created_clue_id = learned.id;
      item.outcome_note = `新线索：${learnedStatement} · 习得技能`;
    } else {
      item.outcome_note = `已记录你的看法：${(input.userText || '').slice(0, 40) || '以真实经历为准'}`;
    }
  } else if (item.kind === '新发现' && (input.action === 'agree' || input.action === 'note_new')) {
    item.status = 'responded';
    item.user_response = input.userText || '先记下';
    const textForClassify = `${item.dimension} ${item.title} ${item.description}`;
    let newType: ClueType = '优势候选';
    let newDim: DimensionType = '性格';
    let statement = item.title.replace(/[（(][^）)]*[）)]/g, '').trim() || item.dimension;

    const scale = assessment.scale_id ? getScaleById(assessment.scale_id) : null;
    const matchedDimSpec = scale?.dimensions.find(
      (d) => item.dimension.includes(d.name) || item.title.includes(d.name),
    );

    if (matchedDimSpec?.clueType && matchedDimSpec?.clueDimension) {
      newType = matchedDimSpec.clueType;
      newDim = matchedDimSpec.clueDimension;
      if (statement === matchedDimSpec.name || statement.length <= 6) {
        statement = `${matchedDimSpec.name}：${matchedDimSpec.highExp}`;
      }
    } else if (/独处|恢复能量/.test(textForClassify)) {
      newType = '能量来源';
      newDim = '能量';
      statement = '独处时更容易恢复能量';
    } else if (/互动|人群.*能量|外向.*高/.test(textForClassify)) {
      newType = '能量来源';
      newDim = '能量';
      statement = '在与人互动和表达时更有能量';
    } else if (/开放|新想法|好奇/.test(textForClassify)) {
      newType = '优势候选';
      newDim = '性格';
      statement = '喜欢接触新想法与新做法';
    } else if (/宜人.*高|合作|体谅/.test(textForClassify)) {
      newType = '优势候选';
      newDim = '关系';
      statement = '看重合作、善于体谅他人感受';
    } else if (/宜人.*低|直说分歧|对事不对人/.test(textForClassify)) {
      newType = '行为模式';
      newDim = '关系';
      statement = '对事不对人，敢于直接表达分歧';
    } else if (/情绪稳定.*低|敏感|压力/.test(textForClassify)) {
      newType = '能量消耗';
      newDim = '能量';
      statement = '对压力和环境变化更敏感，容易思虑消耗';
    } else if (/情绪稳定.*高|平稳/.test(textForClassify)) {
      newType = '优势候选';
      newDim = '性格';
      statement = '面对压力和变动时情绪比较平稳';
    } else if (/尽责|计划|条理/.test(textForClassify)) {
      newType = '优势候选';
      newDim = '能力';
      statement = '做事有计划、讲条理且稳妥落地';
    }

    const newClue = await createClueTool(db, userId, {
      statement: statement.slice(0, 38),
      type: newType,
      dimension: newDim,
      createdBy: '测评解读',
    });
    await addEvidenceTool(db, userId, {
      clueId: newClue.id,
      sourceType: '测评',
      sourceRef: assessment.instrument,
      sourceTitle: assessment.instrument,
      excerpt: `${item.dimension}`,
      interpretation: `${assessment.instrument}新发现特质`,
      strength: '中',
      userConfirmed: false,
      createdBy: '测评解读',
    });
    createdClue = newClue;
    item.created_clue_id = newClue.id;
    item.outcome_note = `已记为新线索（等级：线索）`;
  } else {
    item.status = 'responded';
    item.user_response = input.userText || '不像我';
    item.outcome_note = '你说不像自己 · 不计入证据';
  }

  comparisons[idx] = item;
  const allCompleted = comparisons.every((c) => c.status !== 'pending');

  const { data: updated, error: uErr } = await db
    .from('assessments')
    .update({
      comparisons,
      skipped_items: skippedItems,
      updated_at: new Date().toISOString(),
    })
    .eq('user_id', userId)
    .eq('id', assessment.id)
    .select('*')
    .single();
  if (uErr || !updated) throw new Error('更新测评对照失败');

  if (allCompleted) {
    const { data: prog } = await db.from('progress').select('*').eq('user_id', userId).maybeSingle();
    const modules = {
      ...(prog?.modules || {}),
      assessment: { status: 'completed', completed_at: new Date().toISOString() },
    };
    await db
      .from('progress')
      .update({ modules, updated_at: new Date().toISOString() })
      .eq('user_id', userId);
  }

  const keepPref = prof?.privacy?.keep_raw_assessment;
  const askRawFileDisposal =
    allCompleted && Boolean(updated.raw_file_ref) && (keepPref === null || keepPref === undefined);

  return {
    assessment: updated as AssessmentRecord,
    upgradedClue,
    createdClue,
    allCompleted,
    askRawFileDisposal,
  };
}

export async function disposeAssessmentRawFileTool(
  db: SupabaseClient,
  userId: string,
  input: { assessmentId: string; deleteFile: boolean; rememberChoice?: boolean },
): Promise<{ deleted: boolean }> {
  const { data: row } = await db
    .from('assessments')
    .select('*')
    .eq('user_id', userId)
    .eq('id', input.assessmentId)
    .single();
  if (!row) throw new Error('未找到测评记录');

  if (input.deleteFile && row.raw_file_ref) {
    await db.storage.from('assessments').remove([row.raw_file_ref]).catch(() => null);
    await db
      .from('assessments')
      .update({
        raw_file_ref: null,
        raw_file_deleted_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      })
      .eq('user_id', userId)
      .eq('id', input.assessmentId);
  }

  if (input.rememberChoice !== false) {
    const { data: prof } = await db.from('user_profiles').select('privacy').eq('user_id', userId).single();
    const nextPriv = {
      ...(prof?.privacy || { allow_training: false, retention: '永久' }),
      allow_training: false,
      keep_raw_assessment: !input.deleteFile,
    };
    await db
      .from('user_profiles')
      .update({ privacy: nextPriv, updated_at: new Date().toISOString() })
      .eq('user_id', userId);
  }

  return { deleted: input.deleteFile };
}

// ==================== 站内内置测评（通用量表引擎：启动 / 草稿续答 / 质检提交） ====================

export async function startOrResumeBuiltinAssessmentTool(
  db: SupabaseClient,
  userId: string,
  input: { scaleId: string; forceNew?: boolean },
): Promise<{
  assessment: AssessmentRecord;
  scale: ScaleClientPayload;
  resumed: boolean;
}> {
  await assertNotPausedBySafety(db, userId);

  const scale = getScaleById(input.scaleId);
  const clientScale = getScaleClientPayload(input.scaleId);
  if (!scale || !clientScale) {
    throw new Error(`未找到对应的内置量表：${input.scaleId}`);
  }

  if (!input.forceNew) {
    const { data: existing } = await db
      .from('assessments')
      .select('*')
      .eq('user_id', userId)
      .eq('scale_id', scale.id)
      .eq('parse_status', 'in_progress')
      .order('updated_at', { ascending: false })
      .limit(1)
      .maybeSingle();

    if (existing) {
      return {
        assessment: existing as AssessmentRecord,
        scale: clientScale,
        resumed: true,
      };
    }
  }

  const now = new Date().toISOString();
  const { data, error } = await db
    .from('assessments')
    .insert({
      user_id: userId,
      instrument: scale.instrument,
      instrument_confirmed: true,
      source_mode: 'builtin',
      scale_id: scale.id,
      draft_answers: {},
      current_page: 0,
      started_at: now,
      file_name: scale.title,
      scores: [],
      comparisons: [],
      skipped_items: [],
      counts_as_evidence: scale.countsAsEvidence,
      parse_status: 'in_progress',
    })
    .select('*')
    .single();

  if (error || !data) {
    throw new Error(`创建内置测评失败: ${error?.message || '未知错误'}`);
  }

  return {
    assessment: data as AssessmentRecord,
    scale: clientScale,
    resumed: false,
  };
}

export async function saveBuiltinAssessmentDraftTool(
  db: SupabaseClient,
  userId: string,
  input: {
    assessmentId: string;
    answers: Record<string, number | string>;
    currentPage: number;
  },
): Promise<{ assessment: AssessmentRecord }> {
  await assertNotPausedBySafety(db, userId);

  const { data: row, error } = await db
    .from('assessments')
    .select('*')
    .eq('user_id', userId)
    .eq('id', input.assessmentId)
    .single();

  if (error || !row) throw new Error('未找到进行中的测评记录');
  if (row.parse_status !== 'in_progress') {
    return { assessment: row as AssessmentRecord };
  }

  const mergedAnswers = {
    ...(row.draft_answers || {}),
    ...(input.answers || {}),
  };

  const { data: updated, error: uErr } = await db
    .from('assessments')
    .update({
      draft_answers: mergedAnswers,
      current_page: Math.max(0, Number(input.currentPage || 0)),
      updated_at: new Date().toISOString(),
    })
    .eq('user_id', userId)
    .eq('id', input.assessmentId)
    .select('*')
    .single();

  if (uErr || !updated) throw new Error(`保存作答进度失败: ${uErr?.message || '未知错误'}`);

  return { assessment: updated as AssessmentRecord };
}

export async function submitBuiltinAssessmentTool(
  db: SupabaseClient,
  userId: string,
  input: {
    assessmentId: string;
    answers?: Record<string, number | string>;
    ignoreQualityWarning?: boolean;
  },
): Promise<{
  needsQualityConfirm: boolean;
  qualityWarning?: string;
  qualityReason?: 'straightlining' | 'too_fast' | 'one_sided';
  assessment: AssessmentRecord;
  scores?: ScaleScoreItem[];
}> {
  await assertNotPausedBySafety(db, userId);

  const { data: row, error } = await db
    .from('assessments')
    .select('*')
    .eq('user_id', userId)
    .eq('id', input.assessmentId)
    .single();
  if (error || !row) throw new Error('未找到对应的测评记录');

  const scaleId = String(row.scale_id || '');
  const scale = getScaleById(scaleId);
  if (!scale) throw new Error(`未找到对应的内置量表定义：${scaleId}`);

  const mergedAnswers: Record<string, number | string> = {
    ...(row.draft_answers || {}),
    ...(input.answers || {}),
  };

  // 先确保全部题目已作答
  const scores = scoreScaleAnswers(scale, mergedAnswers);

  // 轻量作答质检（仅在用户尚未确认忽略警告时触发）
  if (!input.ignoreQualityWarning) {
    const startedMs = row.started_at ? new Date(row.started_at).getTime() : 0;
    const elapsedSeconds =
      startedMs > 0 ? Math.max(1, (Date.now() - startedMs) / 1000) : undefined;
    const qc = runScaleQualityCheck(scale, mergedAnswers, elapsedSeconds);
    if (!qc.ok) {
      const { data: savedDraft } = await db
        .from('assessments')
        .update({
          draft_answers: mergedAnswers,
          updated_at: new Date().toISOString(),
        })
        .eq('user_id', userId)
        .eq('id', input.assessmentId)
        .select('*')
        .single();
      return {
        needsQualityConfirm: true,
        qualityWarning: qc.warning,
        qualityReason: qc.reason,
        assessment: (savedDraft || row) as AssessmentRecord,
      };
    }
  }

  const state = await getFullWorkspaceState(db, userId);
  const activeClues = state.clues.filter((c) => c.confidence.level !== '已归档');
  const comparisons = scale.countsAsEvidence
    ? await buildAssessmentComparisons(scale.instrument, scores, activeClues, state.stories, {
        scoringMode: scale.scoringMode,
        topK: scale.topK,
      })
    : [];

  const { data: updated, error: uErr } = await db
    .from('assessments')
    .update({
      draft_answers: mergedAnswers,
      scores,
      comparisons,
      skipped_items: [],
      taken_at: new Date().toISOString().slice(0, 10),
      counts_as_evidence: scale.countsAsEvidence,
      parse_status: 'completed',
      parse_error: null,
      updated_at: new Date().toISOString(),
    })
    .eq('user_id', userId)
    .eq('id', input.assessmentId)
    .select('*')
    .single();

  if (uErr || !updated) throw new Error(`提交测评失败: ${uErr?.message || '未知错误'}`);

  return {
    needsQualityConfirm: false,
    assessment: updated as AssessmentRecord,
    scores,
  };
}
