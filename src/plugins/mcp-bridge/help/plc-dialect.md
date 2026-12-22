# realvirtual ST dialect: the JSON type

`JSON` is a realvirtual extension of IEC 61131-3 Structured Text for dynamic data: objects with keys known only at
run time, lists of changing length, whole MU data documents. It is **not portable to CODESYS/TwinCAT**. The rest of
the language is in `web_help("plc")`.

## Rule for agents — read first

Use `JSON` only when the user asks for it, or when the task really needs dynamic data (keys or list lengths that
only the data know, a whole MU data document as one value). Otherwise write standard ST: the `MU_*` functions for
single values of a load unit and signals for everything between components (`web_help("plc")`). A program with
`JSON` cannot be exported to CODESYS 4 (the export refuses it and names the place).

There is no dialect switch: `JSON` compiles in every program. Every JSON declaration gets the info hint
"JSON is a realvirtual type, not IEC 61131-3: not portable to CODESYS/TwinCAT".

## Declaring and reading

- `j : JSON;` starts as the JSON value null. A start value is a JSON text in a STRING literal, checked when
  compiling: `order : JSON := '{"items":[]}';`. Allowed in `VAR`, `VAR_TEMP` and as `VAR_INPUT` / `VAR_OUTPUT` /
  `VAR_IN_OUT` of your own function blocks, as `VAR_INPUT` and result of a `FUNCTION`.
- Access: field `j.qty`, list index `j.items[i]` (0-based, integer expression), dynamic key `j[key]` (STRING
  expression), chained freely: `j.items[i][key]`. Fixed parts are resolved when compiling.
- A key that is an ST keyword (`to`, `by`, `of`, `do` ...) is written as a string key: `j['to']`, never `j.to`.
- Reading gives a JSON value. Convert it for typed variables with `JSON_TO_INT`, `JSON_TO_DINT`, `JSON_TO_REAL`,
  `JSON_TO_LREAL`, `JSON_TO_BOOL` or `JSON_TO_STRING` `(value)`. A missing path reads null; converting null or a
  value of another kind gives 0 / FALSE / '' and one warning per call site.
- Queries: `JSON_IS_NULL`, `JSON_IS_OBJECT`, `JSON_IS_ARRAY`, `JSON_IS_NUMBER`, `JSON_IS_STRING`, `JSON_IS_BOOL`
  `(value) : BOOL`, `JSON_LEN(value) : INT`, `JSON_HAS(value, key) : BOOL`, `JSON_KEY(value, index) : STRING`
  (the keys of an object in sorted order, for loops).
- `=` / `<>` compare two JSON values by content; every other operator needs converted values.

## Writing

- `j.items[0].sku := 'A';` writes BOOL, integers, REAL/LREAL, STRING and JSON values without a conversion. Missing
  objects on the way are created; a list grows only by one element at its end.
- `JSON_APPEND(target, item)` and `JSON_DELETE(target, keyOrIndex)` change a JSON variable or a path in one and
  return TRUE when something changed. ST has no function call as a statement, so call them as expressions:
  `ok := JSON_APPEND(j.items, 7);`, `ok := JSON_DELETE(j, 'draft');`.
- `a := b;` copies the value: a later change of `b` never changes `a`. There are no references. Copies of large
  values cost time on every scan.
- Limits are those of the MU data: 4096 bytes of canonical JSON text, depth 8, lists up to 256 elements. A write
  over a limit leaves the value unchanged and reports one Problems entry per call site (`plc-json`).

## At the edge

- `JSON_PARSE(text) : JSON` reads a JSON text, e.g. from a STRING signal (invalid text gives null and one warning
  per call site; the same text at the same call site is parsed only once). `JSON_TEXT(value) : STRING` writes the
  canonical text, e.g. into a STRING signal. JSON travels between components only as text: there is no JSON
  signal type.
- `MU_READ(mu) : JSON` reads the whole MU data document of a load unit, `MU_WRITE(mu, value) : BOOL` replaces it
  through the MU data rules (FALSE and a Problems entry when refused).

## Not supported

- `VAR_GLOBAL` with type `JSON` (globals are signals and there is no JSON signal type), JSON in `VAR_EXTERNAL` /
  `AT`, `CONSTANT` JSON variables, arrays of JSON, and a JSON path as the target of an FB output (`=>`); assign the
  output to a variable first.

## DES

JSON variables are program memory: they are part of every DES snapshot and continue identically after a restore.
The DES check treats a JSON variable like an array: `j.n := JSON_TO_INT(j.n) + 1;` without an edge, timer or
step change is D1, and a scan that changes nothing in a JSON value does not count as a change (comparison by
content). `MU_READ` / `MU_WRITE` and the other `MU_*` work in DES on the MU data of the run; a change of MU data
does not wake a program (hint D7 when it reads no signal).

## Example

```iecst
PROGRAM OrderCheck
VAR_EXTERNAL
  OrderText : STRING(1000);
  PartId : DINT;
  Lines : INT;
  Accepted : BOOL;
END_VAR
VAR
  order : JSON := '{"items":[]}';
  key : STRING := 'qty';
  ok : BOOL;
END_VAR
order := JSON_PARSE(OrderText);
Lines := JSON_LEN(order.items);
IF Lines > 0 THEN
  order.items[0][key] := JSON_TO_INT(order.items[0][key]) + 1;
  order['to'] := 'Station2';
  ok := JSON_APPEND(order.history, 'checked');
  ok := JSON_DELETE(order, 'draft');
  Accepted := MU_WRITE(PartId, order);
END_IF;
END_PROGRAM
```
