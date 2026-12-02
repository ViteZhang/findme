import type { ClueType, DimensionType } from './types.ts';

export type ScaleQuestionType = 'likert_5' | 'forced_choice' | 'ranking';

export type ScaleScoringMode = 'dimension_score' | 'top_k_rank' | 'type_profile';

export interface ScaleOption {
  value: number | string;
  label: string;
  shortLabel?: string;
}

export interface ScaleQuestion {
  id: string;
  order: number;
  text: string;
  dimension: string;
  reverse?: boolean;
  // 预留给后续 forced_choice / ranking 题型
  optionA?: { text: string; dimension: string };
  optionB?: { text: string; dimension: string };
}

export interface ScaleDimensionSpec {
  key: string;
  name: string;
  group?: string;
  clueType?: ClueType;
  clueDimension?: DimensionType;
  highExp: string;
  midExp: string;
  lowExp: string;
  highThreshold?: number;
  lowThreshold?: number;
}

export interface ScaleDefinition {
  id: string;
  instrument: string;
  title: string;
  subtitle: string;
  introCoachMessage: string;
  estimatedMinutes: string;
  questionType: ScaleQuestionType;
  scoringMode: ScaleScoringMode;
  topK?: number;
  pageSize: number;
  countsAsEvidence: boolean;
  options: ScaleOption[];
  dimensions: ScaleDimensionSpec[];
  questions: ScaleQuestion[];
}

export interface ScaleSummary {
  id: string;
  instrument: string;
  title: string;
  subtitle: string;
  introCoachMessage: string;
  estimatedMinutes: string;
  questionType: ScaleQuestionType;
  scoringMode: ScaleScoringMode;
  topK?: number;
  pageSize: number;
  totalQuestions: number;
  totalPages: number;
  countsAsEvidence: boolean;
  options: ScaleOption[];
}

export interface ScaleClientPayload extends ScaleSummary {
  questions: Array<{
    id: string;
    order: number;
    text: string;
    optionA?: { text: string };
    optionB?: { text: string };
  }>;
}

export interface ScaleQualityCheckResult {
  ok: boolean;
  reason?: 'straightlining' | 'too_fast' | 'one_sided';
  warning?: string;
}

export interface ScaleScoreItem {
  dimension: string;
  score: number | string;
  explanation: string;
  level?: '偏高' | '均衡' | '偏低';
  rawMean?: number;
  rank?: number;
  group?: string;
  wins?: number;
  strongWins?: number;
}
