// Ported from the prototype's score-result.ts (39ace54e): the prompt score and the format-flaw rule.
// The dispatcher and game scorers come in M1.

export interface PromptScore {
  readonly kind: "prompt"
  readonly score: number // [0, 1]
  readonly details: string
  /**
   * Structured reason a zero score is not an ordinary wrong answer:
   * `no_answer` when the scorer's extraction found nothing to grade,
   * `scorer_error` when the scorer itself failed. Absent otherwise.
   */
  readonly failure?: "no_answer" | "scorer_error" | "abstained"
  /** The `slip` of the declared near miss that set this score. */
  readonly nearMiss?: string
}

/** Credit for a correct answer that ignored the requested answer format (SPEC §7.2). */
export const FORMAT_FLAW_CREDIT = 0.75
/** The near-miss slip a format flaw carries. */
export const FORMAT_FLAW = "format-flaw"

/**
 * Downgrade a full-credit score that was reached only through a looser
 * fallback reading of the output to {@link FORMAT_FLAW_CREDIT}, tagged
 * `nearMiss: format-flaw`. Any other score passes through.
 */
export const asFormatFlaw = (s: PromptScore, flaw: string): PromptScore =>
  s.score === 1
    ? {
        ...s,
        score: FORMAT_FLAW_CREDIT,
        details: `format flaw (${flaw}): ${s.details}`,
        nearMiss: FORMAT_FLAW,
      }
    : s
