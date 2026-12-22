// domain error for actionable cli messages without stack noise
export class FlowshotError extends Error {
  constructor(message, hint = null) {
    super(message);
    this.name = 'FlowshotError';
    this.hint = hint;
  }
}

export const SECRET_VALUES_SYMBOL = Symbol.for('flowshot.secretValues');

// build a redactor function that masks known secret values (longest first)
export function createRedactor(secretValues = []) {
  const list = Array.from(secretValues)
    .filter((val) => typeof val === 'string' && val.length >= 4)
    .sort((a, b) => b.length - a.length);

  return function redact(input) {
    if (typeof input !== 'string' || list.length === 0) {
      return input;
    }
    let output = input;
    for (const secret of list) {
      if (output.includes(secret)) {
        output = output.split(secret).join('***');
      }
    }
    return output;
  };
}
