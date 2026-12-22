// SPDX-License-Identifier: AGPL-3.0-only

// IEC keywords, elementary types and CODESYS declaration/access modifiers are case insensitive.
const RESERVED = new Set(`ACTION AND ARRAY AT BOOL BYTE BY CASE CONFIGURATION CONSTANT CONTINUE
DATE DATE_AND_TIME DINT DIV DO DWORD ELSE ELSIF END_ACTION END_CASE END_CONFIGURATION END_FOR
END_FUNCTION END_FUNCTION_BLOCK END_IF END_INTERFACE END_METHOD END_NAMESPACE END_PROGRAM
END_PROPERTY END_REPEAT END_RESOURCE END_STEP END_STRUCT END_TRANSITION END_TYPE END_VAR END_WHILE
EXIT EXTENDS FALSE FINAL FOR FROM FUNCTION FUNCTION_BLOCK GVL IF IMPLEMENTS IN INTERFACE INTERNAL
INT LDATE LDATE_AND_TIME LDINT LINT LREAL LTIME LTIME_OF_DAY LTOD LWORD METHOD MOD NAMESPACE NON_RETAIN
NOT NULL OF ON OR OVERLAP POINTER PRIVATE PROGRAM PROPERTY PROTECTED PUBLIC READ_ONLY READ_WRITE
REAL REFERENCE REPEAT RESOURCE RETAIN RETURN SINT SIZEOF STEP STRING STRUCT SUPER TASK THEN THIS
TIME TIME_OF_DAY TO TOD TRANSITION TRUE TYPE UDINT UINT ULINT UNION USINT USING VAR VAR_ACCESS
VAR_CONFIG VAR_EXTERNAL VAR_GLOBAL VAR_INPUT VAR_IN_OUT VAR_INST VAR_OUTPUT VAR_STAT VAR_TEMP
WCHAR WHILE WITH WORD WSTRING XOR ABSTRACT EN ENO __NEW __DELETE __QUERYINTERFACE __QUERYPOINTER
__TRY __CATCH __FINALLY __ENDTRY`.split(/\s+/));

export function gvlIdentifier(name: string): string {
  let id = name.replace(/[^A-Za-z0-9_]/g, '_') || 'Signal';
  if (/^[0-9]/.test(id) || RESERVED.has(id.toUpperCase())) id = `_${id}`;
  return id;
}

/** Keep the first ordinal model name for each case-insensitive IEC symbol, regardless of input order. */
export function gvlIdentifiers(signals: readonly { name: string; localName: string }[]): Map<string, string> {
  const used = new Set<string>(), result = new Map<string, string>();
  for (const signal of [...signals].sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0)) {
    const id = gvlIdentifier(signal.localName || signal.name);
    if (used.has(id.toUpperCase())) continue;
    used.add(id.toUpperCase()); result.set(signal.name, id);
  }
  return result;
}
