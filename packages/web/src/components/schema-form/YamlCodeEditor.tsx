import { useEffect, useMemo, useRef } from 'react';
import { EditorState } from '@codemirror/state';
import { EditorView, basicSetup } from 'codemirror';
import { yaml as yamlLang } from '@codemirror/lang-yaml';
import { markdown as markdownLang } from '@codemirror/lang-markdown';
import { oneDark } from '@codemirror/theme-one-dark';
import YAML from 'yaml';
import type { z } from 'zod';

export interface YamlValidationResult {
  valid: boolean;
  errors: string[];
}

/**
 * 实时校验裸 YAML + Zod 红线（CFG-002：放弃脆弱的 YAML AST 保注释写回，直接裸编 + 实时 Zod 报错）
 */
export function validateYamlWithZod(rawYaml: string, schema?: z.ZodTypeAny): YamlValidationResult {
  let parsed: unknown;
  try {
    parsed = YAML.parse(rawYaml);
  } catch (err) {
    return {
      valid: false,
      errors: [`YAML 语法错误: ${err instanceof Error ? err.message : String(err)}`],
    };
  }

  if (!schema) return { valid: true, errors: [] };

  const res = schema.safeParse(parsed ?? {});
  if (res.success) return { valid: true, errors: [] };

  return {
    valid: false,
    errors: res.error.issues.map((iss) => `${iss.path.join('.') || '<root>'}: ${iss.message}`),
  };
}

export interface YamlCodeEditorProps {
  value: string;
  language?: 'yaml' | 'markdown';
  schema?: z.ZodTypeAny;
  onChange: (nextValue: string) => void;
  readOnly?: boolean;
}

export function YamlCodeEditor({
  value,
  language = 'yaml',
  schema,
  onChange,
  readOnly = false,
}: YamlCodeEditorProps) {
  const hostRef = useRef<HTMLDivElement | null>(null);
  const viewRef = useRef<EditorView | null>(null);
  const onChangeRef = useRef(onChange);
  onChangeRef.current = onChange;

  const validation = useMemo(() => {
    if (language !== 'yaml') return { valid: true, errors: [] };
    return validateYamlWithZod(value, schema);
  }, [value, language, schema]);

  useEffect(() => {
    if (!hostRef.current) return;
    const state = EditorState.create({
      doc: value,
      extensions: [
        basicSetup,
        oneDark,
        language === 'yaml' ? yamlLang() : markdownLang(),
        EditorState.readOnly.of(readOnly),
        EditorView.updateListener.of((update) => {
          if (update.docChanged) {
            onChangeRef.current(update.state.doc.toString());
          }
        }),
      ],
    });
    const view = new EditorView({ state, parent: hostRef.current });
    viewRef.current = view;

    return () => {
      view.destroy();
      viewRef.current = null;
    };
  }, [language, readOnly]);

  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    const current = view.state.doc.toString();
    if (current !== value) {
      view.dispatch({
        changes: { from: 0, to: current.length, insert: value },
      });
    }
  }, [value]);

  return (
    <div className="space-y-2">
      <div
        ref={hostRef}
        className={`rounded-lg overflow-hidden border text-xs ${
          validation.valid ? 'border-slate-700' : 'border-red-500'
        }`}
      />
      {!validation.valid && (
        <div className="rounded-md border border-red-800 bg-red-950/60 p-2.5 text-xs text-red-200 space-y-1">
          <div className="font-semibold">Zod 校验未通过（禁止保存）：</div>
          {validation.errors.map((err, i) => (
            <div key={i} className="font-mono">
              • {err}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
