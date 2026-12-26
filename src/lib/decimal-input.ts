/**
 * Turn a comma typed into a decimal field into a point: many phone keyboards have
 * no point there. Pasted text stays, because "1,000" can mean a thousand. The same
 * rule as typeCommasAsPoints of @xian-tech/client.
 */
export function typeCommasAsPoints(page: Document): void {
  page.addEventListener("input", (event) => {
    const { inputType } = event as InputEvent;
    if (!inputType?.startsWith("insert") || inputType.startsWith("insertFrom")) return;
    const field = event.target as HTMLInputElement;
    if (!field.matches('[inputmode="decimal"]')) return;
    const caret = field.selectionStart ?? 0;
    if (field.value[caret - 1] === ",") field.setRangeText(".", caret - 1, caret, "end");
  }, true);
}
