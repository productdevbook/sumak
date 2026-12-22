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

interface BundleOutput {
  readonly entryPoint?: string
  readonly imports: readonly { readonly path: string; readonly kind: string }[]
}

/** The files of a split bundle that load with its entry: all but those behind an `import()`. */
export function firstLoad(outputs: Readonly<Record<string, BundleOutput>>): string[] {
  const loaded = new Set<string>()
  // esbuild calls the module of an `import()` an entry point too.
  const lazy = new Set(
    Object.values(outputs).flatMap(({ imports }) =>
      imports.filter(({ kind }) => kind === "dynamic-import").map(({ path }) => path),
    ),
  )
  const queue = Object.keys(outputs).filter(
    (path) => outputs[path]!.entryPoint !== undefined && !lazy.has(path),
  )
  for (let path = queue.pop(); path !== undefined; path = queue.pop()) {
    if (loaded.has(path) || outputs[path] === undefined) continue
    loaded.add(path)
    for (const found of outputs[path].imports) {
      if (found.kind === "import-statement") queue.push(found.path)
    }
  }
  return [...loaded]
}
