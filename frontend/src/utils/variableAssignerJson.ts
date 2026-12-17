// Keep edited JSON literals from changing their numeric value during JSON serialization.
export class VariableAssignerJsonPrecisionError extends Error {
  constructor() {
    super('VARIABLE_ASSIGNER JSON number would lose precision; quote exact IDs or numbers')
    this.name = 'VariableAssignerJsonPrecisionError'
  }
}

function canonicalNumber(token: string) {
  const match = /^(-?)(\d+)(?:\.(\d+))?(?:[eE]([+-]?\d+))?$/.exec(token)!
  const sign = match[1] ?? ''
  const integer = match[2]!
  const fraction = match[3] ?? ''
  const exponent = match[4] ?? '0'
  const digits = (integer + fraction).replace(/^0+/, '')
  if (!digits) return '0'
  const coefficient = digits.replace(/0+$/, '')
  const power = BigInt(exponent) - BigInt(fraction.length) + BigInt(digits.length - coefficient.length)
  return sign + coefficient + 'e' + power
}

export function parseVariableAssignerJson(text: string): unknown {
  const parsed: unknown = JSON.parse(text)
  // Syntax was validated above. Match strings first so quoted numbers and escaped text are skipped.
  const tokens = /"(?:\\.|[^"\\])*"|(-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)/g
  for (const match of text.matchAll(tokens)) {
    const number = match[1]
    if (number === undefined) continue
    const serialized = JSON.stringify(Number(number))
    if (serialized === 'null' || canonicalNumber(number) !== canonicalNumber(serialized)) {
      throw new VariableAssignerJsonPrecisionError()
    }
  }
  return parsed
}
