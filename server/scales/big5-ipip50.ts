import type { ScaleDefinition } from '../../src/domain/scales.ts';

/**
 * 大五人格标准平衡版（IPIP-50）
 * 题库基于公有领域 IPIP 50-item Big-Five Factor Markers (Goldberg, 1992)，
 * 5 个维度各 10 题（含正反向计分），交错排布（每页 5 题恰好覆盖 5 个维度）。
 */
export const BIG5_IPIP50_SCALE: ScaleDefinition = {
  id: 'big5_ipip50',
  instrument: '大五人格',
  title: '大五人格（标准平衡版）',
  subtitle: '50 道日常状态题 · 10 页（每页 5 题）· 约 5–7 分钟',
  introCoachMessage:
    '一共 50 道日常状态题，分成 10 页、每页 5 题，大概 5–7 分钟，中途离开会自动保存。没有好坏对错，按你平时最真实的状态选就行；测完我们不贴标签，只拿来和你讲过的故事对对账。',
  estimatedMinutes: '5–7 分钟',
  questionType: 'likert_5',
  scoringMode: 'dimension_score',
  pageSize: 5,
  countsAsEvidence: true,
  options: [
    { value: 1, label: '很不符合', shortLabel: '很不符合' },
    { value: 2, label: '较不符合', shortLabel: '较不符合' },
    { value: 3, label: '说不好', shortLabel: '说不好' },
    { value: 4, label: '较符合', shortLabel: '较符合' },
    { value: 5, label: '非常符合', shortLabel: '非常符合' },
  ],
  dimensions: [
    {
      key: 'E',
      name: '外向性',
      highExp: '在人群与互动中更有能量，乐于主动表达',
      midExp: '社交与独处比较均衡，视场景切换状态',
      lowExp: '更多从独处与安静思考中恢复能量',
    },
    {
      key: 'A',
      name: '宜人性',
      highExp: '看重合作、体谅他人感受，容易让人觉得温和好相处',
      midExp: '在顾及他人与坚持己见之间比较平衡',
      lowExp: '对事不对人，敢于直接表达分歧与边界',
    },
    {
      key: 'C',
      name: '尽责性',
      highExp: '做事有计划、讲条理，答应的事通常会稳妥落地',
      midExp: '计划性与灵活度适中，重要节点会收紧节奏',
      lowExp: '更偏随性灵活，不喜欢被繁琐的计划和细则框住',
    },
    {
      key: 'ES',
      name: '情绪稳定性',
      highExp: '面对压力和变动时比较平稳，不容易被情绪长时间牵着走',
      midExp: '情绪起伏和多数人差不多，压力大时会波动但能慢慢缓过来',
      lowExp: '对压力、评价和环境变化更敏感，容易思虑较多',
    },
    {
      key: 'O',
      name: '开放性',
      highExp: '喜欢新想法、新视角和新做法，好奇心比较强',
      midExp: '对新事物与成熟做法保持平衡，既能尝新也看重实用',
      lowExp: '偏好踏实、明确、经过验证的做法，不太爱空想',
    },
  ],
  questions: [
    // 第 1 页（1–5）
    { id: 'b5_01', order: 1, dimension: 'E', reverse: false, text: '在聚会或热闹的场合里，我常常是带动气氛的那个人' },
    { id: 'b5_02', order: 2, dimension: 'A', reverse: true, text: '我平时不太把别人的事放在心上' },
    { id: 'b5_03', order: 3, dimension: 'C', reverse: false, text: '做事之前，我习惯提前做好准备' },
    { id: 'b5_04', order: 4, dimension: 'ES', reverse: true, text: '我很容易因为压力而感到紧绷或焦虑' },
    { id: 'b5_05', order: 5, dimension: 'O', reverse: false, text: '我的表达和词汇比较丰富，喜欢琢磨怎么把想法说透' },

    // 第 2 页（6–10）
    { id: 'b5_06', order: 6, dimension: 'E', reverse: true, text: '在多数场合里，我话不算多' },
    { id: 'b5_07', order: 7, dimension: 'A', reverse: false, text: '我对身边的人和他们的故事挺感兴趣' },
    { id: 'b5_08', order: 8, dimension: 'C', reverse: true, text: '我经常随手把东西乱放，不太顾得上收拾' },
    { id: 'b5_09', order: 9, dimension: 'ES', reverse: false, text: '大多数时候，我的状态都比较放松、平稳' },
    { id: 'b5_10', order: 10, dimension: 'O', reverse: true, text: '我对抽象的概念或理论不太容易提得起兴趣' },

    // 第 3 页（11–15）
    { id: 'b5_11', order: 11, dimension: 'E', reverse: false, text: '和一群人待在一起时，我觉得挺自在的' },
    { id: 'b5_12', order: 12, dimension: 'A', reverse: true, text: '有时候我说话太直，容易无意间刺到别人' },
    { id: 'b5_13', order: 13, dimension: 'C', reverse: false, text: '我做事比较留意细节，不容易漏掉关键点' },
    { id: 'b5_14', order: 14, dimension: 'ES', reverse: true, text: '我常常会提前担心很多可能出岔子的事' },
    { id: 'b5_15', order: 15, dimension: 'O', reverse: false, text: '我的想象力比较活跃，脑子里常冒出各种画面或点子' },

    // 第 4 页（16–20）
    { id: 'b5_16', order: 16, dimension: 'E', reverse: true, text: '在团队或群体里，我更习惯退在后面，不太爱抢风头' },
    { id: 'b5_17', order: 17, dimension: 'A', reverse: false, text: '别人难过或遇到难处时，我很容易感同身受' },
    { id: 'b5_18', order: 18, dimension: 'C', reverse: true, text: '事情一多，我容易把节奏和桌面都搞得有点乱' },
    { id: 'b5_19', order: 19, dimension: 'ES', reverse: false, text: '我很少陷入长时间的低落或沮丧' },
    { id: 'b5_20', order: 20, dimension: 'O', reverse: true, text: '我不怎么对天马行空的抽象话题感兴趣' },

    // 第 5 页（21–25）
    { id: 'b5_21', order: 21, dimension: 'E', reverse: false, text: '我常常会主动开启话题，先和别人聊起来' },
    { id: 'b5_22', order: 22, dimension: 'A', reverse: true, text: '如果不是分内的事，我不太关心别人的麻烦' },
    { id: 'b5_23', order: 23, dimension: 'C', reverse: false, text: '手头有待办或琐事时，我倾向于尽快处理掉，不拖着' },
    { id: 'b5_24', order: 24, dimension: 'ES', reverse: true, text: '一点突发状况或小插曲，就容易让我心烦意乱' },
    { id: 'b5_25', order: 25, dimension: 'O', reverse: false, text: '面对问题时，我经常能想出挺不错的新点子' },

    // 第 6 页（26–30）
    { id: 'b5_26', order: 26, dimension: 'E', reverse: true, text: '很多时候我觉得没什么非说不可的话，宁愿安静听着' },
    { id: 'b5_27', order: 27, dimension: 'A', reverse: false, text: '我心挺软的，不太忍心对别人太苛刻' },
    { id: 'b5_28', order: 28, dimension: 'C', reverse: true, text: '用完东西后，我常常忘记放回原来的地方' },
    { id: 'b5_29', order: 29, dimension: 'ES', reverse: true, text: '遇到不顺心的事，我心里很容易冒火或烦躁' },
    { id: 'b5_30', order: 30, dimension: 'O', reverse: true, text: '比起天马行空地想象，我更看重眼前的现实情况' },

    // 第 7 页（31–35）
    { id: 'b5_31', order: 31, dimension: 'E', reverse: false, text: '在聚会或社交活动里，我能和很多不同的人聊得来' },
    { id: 'b5_32', order: 32, dimension: 'A', reverse: true, text: '其实我平时对别人过得怎么样并不是很感兴趣' },
    { id: 'b5_33', order: 33, dimension: 'C', reverse: false, text: '我喜欢生活和工作有秩序、有条理' },
    { id: 'b5_34', order: 34, dimension: 'ES', reverse: true, text: '我的情绪起伏有时挺大的，一会儿好一会儿低落' },
    { id: 'b5_35', order: 35, dimension: 'O', reverse: false, text: '接触新概念或新领域时，我通常理解得比较快' },

    // 第 8 页（36–40）
    { id: 'b5_36', order: 36, dimension: 'E', reverse: true, text: '我不太喜欢成为全场注目的焦点' },
    { id: 'b5_37', order: 37, dimension: 'A', reverse: false, text: '朋友或同事需要帮忙时，我愿意专门腾出时间照顾对方' },
    { id: 'b5_38', order: 38, dimension: 'C', reverse: true, text: '遇到枯燥的例行任务时，我有时会想办法绕开或拖延' },
    { id: 'b5_39', order: 39, dimension: 'ES', reverse: true, text: '我隔三岔五就会觉得心情莫名其妙地沉下来' },
    { id: 'b5_40', order: 40, dimension: 'O', reverse: false, text: '我喜欢用准确、有层次的语言来表达复杂想法' },

    // 第 9 页（41–45）
    { id: 'b5_41', order: 41, dimension: 'E', reverse: false, text: '被大家围着看或站到台前时，我并不会觉得别扭' },
    { id: 'b5_42', order: 42, dimension: 'A', reverse: false, text: '我能敏锐地察觉到别人当下真实的情绪变化' },
    { id: 'b5_43', order: 43, dimension: 'C', reverse: false, text: '我会给自己列计划或日程，并尽量按节奏推进' },
    { id: 'b5_44', order: 44, dimension: 'ES', reverse: true, text: '小事堆积起来时，我比较容易被激怒或失去耐心' },
    { id: 'b5_45', order: 45, dimension: 'O', reverse: false, text: '我平时会专门花时间去思考、复盘和琢磨事情背后的规律' },

    // 第 10 页（46–50）
    { id: 'b5_46', order: 46, dimension: 'E', reverse: true, text: '面对不熟的陌生人时，我通常会比较安静、慢热' },
    { id: 'b5_47', order: 47, dimension: 'A', reverse: false, text: '和我相处时，别人通常容易放松下来、觉得自在' },
    { id: 'b5_48', order: 48, dimension: 'C', reverse: false, text: '交给我的工作，我要求自己做得细致、经得起检验' },
    { id: 'b5_49', order: 49, dimension: 'ES', reverse: true, text: '我经常会觉得莫名烦闷、心里不太踏实' },
    { id: 'b5_50', order: 50, dimension: 'O', reverse: false, text: '我脑子里经常冒出各种新点子，总想试试不一样的做法' },
  ],
};
