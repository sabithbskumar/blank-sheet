import LineBreaker from "linebreak";

export interface BreakOpportunity {
  position: number;
  required: boolean;
}

/** UAX #14 break opportunities — positions are character offsets into `text`. */
export function findBreakOpportunities(text: string): BreakOpportunity[] {
  const breaker = new LineBreaker(text);
  const breaks: BreakOpportunity[] = [];
  let bk = breaker.nextBreak();
  while (bk) {
    breaks.push({ position: bk.position, required: bk.required });
    bk = breaker.nextBreak();
  }
  return breaks;
}
