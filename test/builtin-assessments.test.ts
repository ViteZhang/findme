import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { PGlite } from '@electric-sql/pglite';
import {
  respondAssessmentComparisonTool,
  saveBuiltinAssessmentDraftTool,
  startOrResumeBuiltinAssessmentTool,
  submitBuiltinAssessmentTool,
} from '../server/assessment-values.ts';
import { wrapPgliteAsSupabase } from '../server/runtime-db.ts';
import { BIG5_IPIP50_SCALE } from '../server/scales/big5-ipip50.ts';
import { VIA_STRENGTHS_72_SCALE } from '../server/scales/via-strengths-72.ts';
import {
  getScaleById,
  listBuiltinScaleSummaries,
  runScaleQualityCheck,
  scoreScaleAnswers,
} from '../server/scales/registry.ts';
import {
  addEvidenceTool,
  createClueTool,
  getFullWorkspaceState,
  saveStoryTool,
} from '../server/tools.ts';

async function createMigratedTestDb() {
  const pg = new PGlite();
  await pg.exec(`
    create schema if not exists auth;
    create table auth.users (id uuid primary key);
    create or replace function auth.uid() returns uuid language sql stable as $$
      select '00000000-0000-0000-0000-000000000001'::uuid;
    $$;
    do $$ begin
      if not exists (select 1 from pg_roles where rolname = 'anon') then create role anon; end if;
      if not exists (select 1 from pg_roles where rolname = 'authenticated') then create role authenticated; end if;
    end $$;
  `);
  const migrationsDir = path.resolve(process.cwd(), 'supabase/migrations');
  const sqlFiles = fs
    .readdirSync(migrationsDir)
    .filter((f) => f.endsWith('.sql'))
    .sort();
  for (const file of sqlFiles) {
    await pg.exec(fs.readFileSync(path.join(migrationsDir, file), 'utf8'));
  }
  const userId = '44444444-4444-4444-8444-444444444444';
  await pg.exec(`insert into auth.users (id) values ('${userId}');`);
  return { pg, db: wrapPgliteAsSupabase(pg), userId };
}

test('IPIP-50 题库结构完整性、分页交错排布、正反向计分与作答质检', () => {
  const summaries = listBuiltinScaleSummaries();
  assert.equal(summaries.length >= 1, true);
  const big5 = getScaleById('big5_ipip50');
  if (!big5) throw new Error('big5_ipip50 scale not found');
  assert.equal(big5.questions.length, 50);
  assert.equal(big5.pageSize, 5);
  assert.equal(big5.dimensions.length, 5);

  // 每维度恰好 10 题，且每页 5 题恰好覆盖 5 个不同维度
  for (const dim of big5.dimensions) {
    const dimItems = BIG5_IPIP50_SCALE.questions.filter((q) => q.dimension === dim.key);
    assert.equal(dimItems.length, 10, `维度 ${dim.name} 应有 10 题`);
  }
  for (let p = 0; p < 10; p++) {
    const pageDims = new Set(
      BIG5_IPIP50_SCALE.questions.slice(p * 5, p * 5 + 5).map((q) => q.dimension),
    );
    assert.equal(pageDims.size, 5, `第 ${p + 1} 页应覆盖 5 个不同维度`);
  }

  // 构造典型答案：高尽责(C)、低外向(E)、高开放(O)、均衡宜人(A)、均衡情绪稳定(ES)
  const answers: Record<string, number> = {};
  for (const q of BIG5_IPIP50_SCALE.questions) {
    if (q.dimension === 'C') {
      answers[q.id] = q.reverse ? 1 : 5; // 尽责性最高
    } else if (q.dimension === 'E') {
      answers[q.id] = q.reverse ? 5 : 1; // 外向性最低
    } else if (q.dimension === 'O') {
      answers[q.id] = q.reverse ? 2 : 4; // 开放性偏高 (75)
    } else {
      answers[q.id] = 3; // 均衡 (50)
    }
  }

  const scores = scoreScaleAnswers(big5, answers);
  const byName = new Map(scores.map((s) => [s.dimension, s]));
  assert.equal(byName.get('尽责性')?.score, 99);
  assert.equal(byName.get('尽责性')?.level, '偏高');
  assert.equal(byName.get('外向性')?.score, 1);
  assert.equal(byName.get('外向性')?.level, '偏低');
  assert.equal(byName.get('开放性')?.score, 75);
  assert.equal(byName.get('开放性')?.level, '偏高');
  assert.equal(byName.get('宜人性')?.score, 50);
  assert.equal(byName.get('情绪稳定性')?.score, 50);

  // 质检：全选 3 触发机械作答提醒
  const allThree: Record<string, number> = {};
  for (const q of big5.questions) allThree[q.id] = 3;
  const qcStraight = runScaleQualityCheck(big5, allThree, 120);
  assert.equal(qcStraight.ok, false);
  assert.equal(qcStraight.reason, 'straightlining');

  // 质检：10 秒答完 50 题触发过快提醒
  const qcFast = runScaleQualityCheck(big5, answers, 10);
  assert.equal(qcFast.ok, false);
  assert.equal(qcFast.reason, 'too_fast');

  // 质检：正常耗时与区分度通过
  const qcOk = runScaleQualityCheck(big5, answers, 240);
  assert.equal(qcOk.ok, true);
});

test('站内内置测评全链路：启动 → 断点续答 → 质检拦截与确认 → 故事对照升级线索 → 无原件询问且重测去重', async () => {
  const { pg, db, userId } = await createMigratedTestDb();

  // 准备前置故事与「中」置信度线索，验证测评对照可助推线索升「高」
  const story1 = await saveStoryTool(db, userId, {
    mode: '高光',
    title: '统筹 200 人校园迎新活动',
    domain: '学业',
    star: {
      situation: '流程混乱',
      task: '作为总负责人统筹 200 人活动',
      action: '把混乱事项拆成清晰流程与时间表',
      result: '活动顺利落地，大家评价很有条理',
    },
    keyMoment: '前期把一团乱麻理清楚',
    feelings: ['投入', '笃定'],
    emotionIntensity: 4,
    completeness: '完整',
  });
  const story2 = await saveStoryTool(db, userId, {
    mode: '高光',
    title: '重构跨部门项目排期',
    domain: '工作',
    star: {
      situation: '需求频繁变动导致延期',
      task: '负责梳理里程碑与风险清单',
      action: '建立结构化排期看板与每日同步机制',
      result: '提前三天交付',
    },
    keyMoment: '把混乱需求梳理成结构化路径',
    feelings: ['踏实'],
    emotionIntensity: 3,
    completeness: '完整',
  });

  const clue = await createClueTool(db, userId, {
    statement: '擅长把复杂混乱的事结构化梳理清楚',
    type: '优势候选',
    dimension: '能力',
    keywords: ['结构化', '梳理', '条理'],
    createdBy: '经历挖掘',
    userStance: '认同',
  });
  await addEvidenceTool(db, userId, {
    clueId: clue.id,
    sourceType: '经历',
    sourceRef: story1.id,
    sourceTitle: story1.title,
    storyId: story1.id,
    excerpt: '前期把一团乱麻理清楚',
    interpretation: '在混乱中建立秩序',
    strength: '强',
    userConfirmed: true,
    createdBy: '经历挖掘',
  });
  await addEvidenceTool(db, userId, {
    clueId: clue.id,
    sourceType: '经历',
    sourceRef: story2.id,
    sourceTitle: story2.title,
    storyId: story2.id,
    excerpt: '建立结构化排期看板',
    interpretation: '再次展现结构化能力',
    strength: '中',
    userConfirmed: true,
    createdBy: '经历挖掘',
  });

  // 1. 启动站内大五人格
  const started = await startOrResumeBuiltinAssessmentTool(db, userId, {
    scaleId: 'big5_ipip50',
  });
  assert.equal(started.resumed, false);
  assert.equal(started.assessment.parse_status, 'in_progress');
  assert.equal(started.assessment.source_mode, 'builtin');
  assert.equal(started.scale.questions.length, 50);

  // 2. 保存第 1 页草稿，再重新进入应自动续答
  await saveBuiltinAssessmentDraftTool(db, userId, {
    assessmentId: started.assessment.id,
    answers: { b5_01: 2, b5_02: 3, b5_03: 5, b5_04: 3, b5_05: 4 },
    currentPage: 1,
  });
  const resumed = await startOrResumeBuiltinAssessmentTool(db, userId, {
    scaleId: 'big5_ipip50',
  });
  assert.equal(resumed.resumed, true);
  assert.equal(resumed.assessment.id, started.assessment.id);
  assert.equal(resumed.assessment.current_page, 1);
  assert.equal(resumed.assessment.draft_answers?.b5_03, 5);

  // 3. 提交全选 3 触发质检警告
  const allThree: Record<string, number> = {};
  for (const q of BIG5_IPIP50_SCALE.questions) allThree[q.id] = 3;
  const warned = await submitBuiltinAssessmentTool(db, userId, {
    assessmentId: started.assessment.id,
    answers: allThree,
  });
  assert.equal(warned.needsQualityConfirm, true);
  assert.ok(warned.qualityWarning);
  assert.equal(warned.assessment.parse_status, 'in_progress');

  // 4. 提交真实有区分度的 50 题答案（高尽责 + 低外向 + 高开放）
  const realistic: Record<string, number> = {};
  for (const q of BIG5_IPIP50_SCALE.questions) {
    if (q.dimension === 'C') realistic[q.id] = q.reverse ? 1 : 5;
    else if (q.dimension === 'E') realistic[q.id] = q.reverse ? 5 : 1;
    else if (q.dimension === 'O') realistic[q.id] = q.reverse ? 2 : 4;
    else realistic[q.id] = 3;
  }
  const submitted = await submitBuiltinAssessmentTool(db, userId, {
    assessmentId: started.assessment.id,
    answers: realistic,
    ignoreQualityWarning: true,
  });
  assert.equal(submitted.needsQualityConfirm, false);
  assert.equal(submitted.assessment.parse_status, 'completed');
  assert.equal(submitted.assessment.scores.length, 5);
  assert.ok(submitted.assessment.comparisons.length >= 2);
  assert.equal(submitted.assessment.raw_file_ref, null);

  // 5. 逐条回应对照：确认「吻合」项后线索升至「高」，且不询问删除原文件（askRawFileDisposal === false）
  const matchItem = submitted.assessment.comparisons.find((c) => c.kind === '吻合');
  assert.ok(matchItem, '应命中与结构化线索的吻合对照项');

  let lastResp: any = null;
  for (const cmp of submitted.assessment.comparisons) {
    if (cmp.id === matchItem.id) {
      lastResp = await respondAssessmentComparisonTool(db, userId, {
        assessmentId: submitted.assessment.id,
        comparisonId: cmp.id,
        action: 'agree',
      });
      assert.ok(lastResp.upgradedClue, '确认吻合后线索应升级到高置信度');
      assert.equal(lastResp.upgradedClue.confidence.level, '高');
    } else {
      lastResp = await respondAssessmentComparisonTool(db, userId, {
        assessmentId: submitted.assessment.id,
        comparisonId: cmp.id,
        action: 'skip',
      });
    }
  }
  assert.equal(lastResp.allCompleted, true);
  assert.equal(lastResp.askRawFileDisposal, false);

  // 6. 验证状态同步：线索达到 N=3, S=2, W+=3.0, 高
  const state = await getFullWorkspaceState(db, userId);
  const updatedClue = state.clues.find((c) => c.id === clue.id);
  assert.equal(updatedClue?.confidence.level, '高');
  assert.equal(updatedClue?.confidence.N, 3);
  assert.equal(updatedClue?.confidence.S, 2);

  await pg.close();
});

test('VIA-72 题库结构完整性、12 页交错排布、top_k_rank 计分与破平规则', () => {
  const summaries = listBuiltinScaleSummaries();
  assert.equal(summaries.some((s) => s.id === 'via_strengths_72'), true);

  const via = getScaleById('via_strengths_72');
  if (!via) throw new Error('via_strengths_72 scale not found');
  assert.equal(via.questions.length, 72);
  assert.equal(via.pageSize, 6);
  assert.equal(via.dimensions.length, 24);
  assert.equal(via.scoringMode, 'top_k_rank');
  assert.equal(via.topK, 5);

  // 每项优势恰好 3 题（2 正向 + 1 反向）
  for (const dim of via.dimensions) {
    const dimItems = VIA_STRENGTHS_72_SCALE.questions.filter((q) => q.dimension === dim.key);
    assert.equal(dimItems.length, 3, `优势 ${dim.name} 应有 3 题`);
    assert.equal(
      dimItems.filter((q) => !q.reverse).length,
      2,
      `优势 ${dim.name} 应有 2 道正向题`,
    );
    assert.equal(
      dimItems.filter((q) => q.reverse).length,
      1,
      `优势 ${dim.name} 应有 1 道反向题`,
    );
  }

  // 每页 6 题均覆盖 6 个不同优势
  for (let p = 0; p < 12; p++) {
    const pageDims = new Set(
      VIA_STRENGTHS_72_SCALE.questions.slice(p * 6, p * 6 + 6).map((q) => q.dimension),
    );
    assert.equal(pageDims.size, 6, `第 ${p + 1} 页应覆盖 6 个不同优势`);
  }

  // 构造同分破平测试数据：
  // curiosity = 14 (5,5,4)
  // creativity = 13, extremeCount=2 (5,5,3)
  // judgment = 13, extremeCount=1, round2=5 (4,5,4)
  // love_of_learning = 13, extremeCount=1, round2=4 (5,4,4)
  // perspective = 12 (4,4,4)
  // leadership = 4 (1,1,2) -> 靠后
  const answers: Record<string, number> = {};
  for (const q of via.questions) {
    answers[q.id] = 3; // 默认中性 9 分
  }
  const setDimScores = (dimKey: string, r1: number, r2: number, r3Eff: number) => {
    const items = via.questions.filter((q) => q.dimension === dimKey).sort((a, b) => a.order - b.order);
    answers[items[0].id] = r1;
    answers[items[1].id] = r2;
    answers[items[2].id] = items[2].reverse ? 6 - r3Eff : r3Eff;
  };

  setDimScores('curiosity', 5, 5, 4); // 14
  setDimScores('creativity', 5, 5, 3); // 13, extreme=2
  setDimScores('judgment', 4, 5, 4); // 13, extreme=1, round2=5
  setDimScores('love_of_learning', 5, 4, 4); // 13, extreme=1, round2=4
  setDimScores('perspective', 4, 4, 4); // 12
  setDimScores('leadership', 1, 1, 2); // 4

  const scores = scoreScaleAnswers(via, answers);
  assert.equal(scores.length, 24);
  assert.equal(scores[0].dimension, '好奇心');
  assert.equal(scores[0].rank, 1);
  assert.equal(scores[0].level, '偏高');
  assert.equal(scores[1].dimension, '创造力');
  assert.equal(scores[1].rank, 2);
  assert.equal(scores[2].dimension, '判断力');
  assert.equal(scores[2].rank, 3);
  assert.equal(scores[3].dimension, '热爱学习');
  assert.equal(scores[3].rank, 4);
  assert.equal(scores[4].dimension, '洞察力');
  assert.equal(scores[4].rank, 5);
  assert.equal(scores[4].level, '偏高');
  assert.equal(scores[5].level, '均衡');
  assert.equal(scores[23].dimension, '领导力');
  assert.equal(scores[23].rank, 24);
  assert.equal(scores[23].level, '偏低');

  // 质检：全选 4 触发机械作答提醒
  const allFour: Record<string, number> = {};
  for (const q of via.questions) allFour[q.id] = 4;
  assert.equal(runScaleQualityCheck(via, allFour, 300).reason, 'straightlining');

  // 质检：20 秒答完 72 题触发过快提醒
  assert.equal(runScaleQualityCheck(via, answers, 20).reason, 'too_fast');
  assert.equal(runScaleQualityCheck(via, answers, 360).ok, true);
});

test('VIA 站内测评全链路：断点续答 → Top 5 对账 → 新发现按维度映射线索分类', async () => {
  const { pg, db, userId } = await createMigratedTestDb();

  const story1 = await saveStoryTool(db, userId, {
    mode: '高光',
    title: '临危牵头 200 人活动排期',
    domain: '学业',
    star: {
      situation: '现场人员分工混乱',
      task: '作为总负责人统筹协调 200 人',
      action: '把复杂脉络理清并协调大家补位',
      result: '活动圆满完成',
    },
    keyMoment: '退一步看清全局脉络',
    feelings: ['投入'],
    emotionIntensity: 4,
    completeness: '完整',
  });

  const clue = await createClueTool(db, userId, {
    statement: '擅长看清复杂事务的全局脉络',
    type: '优势候选',
    dimension: '能力',
    keywords: ['全局', '脉络', '洞察'],
    createdBy: '经历挖掘',
    userStance: '认同',
  });
  await addEvidenceTool(db, userId, {
    clueId: clue.id,
    sourceType: '经历',
    sourceRef: story1.id,
    sourceTitle: story1.title,
    storyId: story1.id,
    excerpt: '退一步看清全局脉络',
    interpretation: '展现洞察力',
    strength: '强',
    userConfirmed: true,
    createdBy: '经历挖掘',
  });

  const started = await startOrResumeBuiltinAssessmentTool(db, userId, {
    scaleId: 'via_strengths_72',
  });
  assert.equal(started.scale.totalQuestions, 72);
  assert.equal(started.scale.totalPages, 12);
  assert.equal(started.assessment.instrument, 'VIA');

  await saveBuiltinAssessmentDraftTool(db, userId, {
    assessmentId: started.assessment.id,
    answers: { via_01: 5, via_07: 5 },
    currentPage: 2,
  });
  const resumed = await startOrResumeBuiltinAssessmentTool(db, userId, {
    scaleId: 'via_strengths_72',
  });
  assert.equal(resumed.resumed, true);
  assert.equal(resumed.assessment.current_page, 2);

  // 构造答卷：洞察力/好奇心/创造力/真诚/审美与欣赏 进 Top 5，领导力 排在靠后
  const answers: Record<string, number> = {};
  for (const q of VIA_STRENGTHS_72_SCALE.questions) {
    if (['perspective', 'curiosity', 'creativity', 'honesty', 'appreciation_of_beauty'].includes(q.dimension)) {
      answers[q.id] = q.reverse ? 1 : 5;
    } else if (q.dimension === 'leadership') {
      answers[q.id] = q.reverse ? 5 : 1;
    } else {
      answers[q.id] = 3;
    }
  }

  const submitted = await submitBuiltinAssessmentTool(db, userId, {
    assessmentId: started.assessment.id,
    answers,
    ignoreQualityWarning: true,
  });
  assert.equal(submitted.assessment.parse_status, 'completed');
  assert.equal(submitted.assessment.scores.length, 24);
  assert.ok(submitted.assessment.comparisons.some((c) => c.kind === '吻合' && c.target_clue_id === clue.id));
  assert.ok(submitted.assessment.comparisons.some((c) => c.kind === '值得聊聊'));

  // 回应「新发现」项（如好奇心），应按 VIA 维度配置归类为「能量来源 / 能量」
  const newDiscovery = submitted.assessment.comparisons.find(
    (c) => c.kind === '新发现' && c.dimension.includes('好奇心'),
  );
  assert.ok(newDiscovery, '应包含好奇心新发现对照项');
  const newResp = await respondAssessmentComparisonTool(db, userId, {
    assessmentId: submitted.assessment.id,
    comparisonId: newDiscovery.id,
    action: 'note_new',
  });
  assert.equal(newResp.createdClue.type, '能量来源');
  assert.equal(newResp.createdClue.dimension, '能量');

  await pg.close();
});
