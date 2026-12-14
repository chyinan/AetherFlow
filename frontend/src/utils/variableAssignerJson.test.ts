import { describe, expect, it } from 'vitest'
import { parseVariableAssignerJson, VariableAssignerJsonPrecisionError } from './variableAssignerJson'

describe('edited variable-assignment JSON numeric round trips', () => {
  it.each([
    '0', 'false', 'null', '-0', '1.2300', '1.23e2', '1e20',
    '9007199254740992', '1000000000000000100',
    '{"items":[0.1,1.0e+3,null,false],"nested":{"ready":true}}',
  ])('retains an unchanged JSON value: %s', text => {
    expect(parseVariableAssignerJson(text)).toEqual(JSON.parse(text))
  })

  it('skips quoted digits, escaped quotes and numeric property names', () => {
    const value = { '1234567890123456789': 'escaped quote " and \\ digits 1e309', ids: ['1234567890123456789'] }
    expect(parseVariableAssignerJson(JSON.stringify(value))).toEqual(value)
  })

  it.each([
    '1234567890123456789', '9007199254740993', '-9007199254740993',
    '{"items":[1,{"orderId":1234567890123456789}]}',
    '1e309', '1e-500', '0.10000000000000001',
  ])('rejects a numeric value that would change when saved: %s', text => {
    expect(() => parseVariableAssignerJson(text)).toThrow(VariableAssignerJsonPrecisionError)
  })

  it('keeps syntax failures distinct from precision failures', () => {
    expect(() => parseVariableAssignerJson('{')).toThrow(SyntaxError)
  })
})
