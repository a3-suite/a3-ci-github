import fs from 'node:fs';
import { fail } from './io';

export const actionInput = (name: string, { required = true, singleLine = true } = {}): string => {
  const value = process.env[`INPUT_${name.toUpperCase()}`] ?? '';
  if (required && !value) fail(`input-missing:${name}`);
  if (singleLine && /[\0\r\n]/.test(value)) fail(`input-invalid:${name}`);
  return value;
};

export const actionOutputPath = (): string => {
  const outputPath = process.env.GITHUB_OUTPUT;
  if (!outputPath || /[\0\r\n]/.test(outputPath)) fail('output-path-invalid');
  return outputPath;
};

export const appendActionOutputs = (outputPath: string, outputs: Record<string, string>): void =>
  fs.appendFileSync(outputPath, Object.entries(outputs).map(([key, value]) => `${key}=${value}\n`).join(''), 'utf8');
