export function overBudget(
  measured: Readonly<Record<string, number>>,
  baseline: Readonly<Record<string, number>>,
  tolerance: number,
): string[] {
  const problems: string[] = []
  for (const name of new Set([...Object.keys(baseline), ...Object.keys(measured)])) {
    const now = measured[name]
    const before = baseline[name]
    if (now === undefined) problems.push(`${name}: in the baseline but not measured`)
    else if (before === undefined) problems.push(`${name}: measured but not in the baseline`)
    else if ((now - before) / before > tolerance) {
      const growth = ((now / before - 1) * 100).toFixed(1)
      problems.push(`${name}: ${now} is ${growth} % above ${before}`)
    }
  }
  return problems
}
