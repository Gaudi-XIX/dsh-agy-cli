// Interactive User Decision & Choice Quick-Actions for dsh-agy-link.
//
// Detects decision sections and choice prompts in model responses (e.g.
// "### 💬 请您拍板：", "### 💬 接下来请您指示：", "### 请选择：")
// and attaches quick-action chip buttons that insert the user's selected choice
// straight into DSH's chat composer.
//
// Detection rules are ported from amlyczz/dsh-agy-link PR #416
// (src/client/decisions.ts @@ -111 / @@ -334, v0.6.190, 2026-12-21) and
// adapted to this file's heading-only scan: English bare words are gone,
// explanatory lead-ins are excluded, and a decision list must be the final
// block in its section.

const DECISION_CSS = `
.agy-decision-container {
  margin: 10px 0 6px 0;
  padding: 10px 12px;
  border-radius: 8px;
  background: var(--dsw-alias-bg-l2, rgba(127, 127, 127, 0.07));
  border: 1px dashed var(--dsw-alias-border-l3, rgba(127, 127, 127, 0.3));
}

.agy-decision-header {
  font-size: 12px;
  font-weight: 600;
  color: var(--dsw-alias-label-secondary, #aaa);
  margin-bottom: 8px;
  display: flex;
  align-items: center;
  gap: 6px;
}

.agy-decision-chips {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
}

.agy-decision-chip {
  background: var(--dsw-alias-bg-l1, rgba(255, 255, 255, 0.05));
  border: 1px solid var(--dsw-alias-border-l2, rgba(127, 127, 127, 0.25));
  color: var(--dsw-alias-label-primary, #eee);
  padding: 5px 12px;
  border-radius: 999px;
  cursor: pointer;
  font-size: 12px;
  font-weight: 500;
  display: inline-flex;
  align-items: center;
  gap: 6px;
  transition: all 0.15s ease;
  user-select: none;
  box-shadow: 0 1px 3px rgba(0, 0, 0, 0.1);
  text-align: left;
  max-width: 100%;
}

.agy-decision-chip:hover {
  background: var(--dsw-alias-bg-hover, rgba(127, 127, 127, 0.18));
  border-color: var(--dsw-alias-border-l4, rgba(127, 127, 127, 0.5));
  transform: translateY(-1px);
  box-shadow: 0 2px 6px rgba(0, 0, 0, 0.18);
}

.agy-decision-chip:active {
  transform: translateY(0);
}

.agy-decision-chip.selected {
  background: rgba(16, 185, 129, 0.15);
  border-color: #10b981;
  color: #10b981;
}

.agy-decision-chip-num {
  font-weight: 700;
  opacity: 0.8;
}

.agy-decision-chip-text {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
`;

function injectStyles(): void {
  if (typeof document === 'undefined') return;
  const styleId = 'dsh-agy-link-decisions-css';
  if (document.getElementById(styleId) === null) {
    const st = document.createElement('style');
    st.id = styleId;
    st.textContent = DECISION_CSS;
    const host = document.head ?? document.documentElement;
    if (host) host.appendChild(st);
  }
}

/**
 * Insert text directly into DSH's chat composer
 */
export function insertTextIntoChatComposer(text: string): boolean {
  if (typeof document === 'undefined' || !text) return false;
  const inputEl =
    document.querySelector<HTMLElement>('[data-composer-input]') ??
    document.querySelector<HTMLElement>('[role="textbox"][contenteditable="true"]') ??
    document.querySelector<HTMLTextAreaElement>('textarea');

  if (!inputEl) return false;
  inputEl.focus();

  if (inputEl instanceof HTMLTextAreaElement || inputEl instanceof HTMLInputElement) {
    const start = inputEl.selectionStart ?? inputEl.value.length;
    const end = inputEl.selectionEnd ?? inputEl.value.length;
    inputEl.setRangeText(text, start, end, 'end');
    inputEl.dispatchEvent(new Event('input', { bubbles: true }));
    inputEl.dispatchEvent(new Event('change', { bubbles: true }));
    return true;
  }

  // Lexical / ContentEditable
  try {
    const ok = document.execCommand('insertText', false, text);
    if (ok) return true;
  } catch {
    // ignore
  }

  // Fallback direct text update
  const existing = inputEl.textContent?.trim() ?? '';
  inputEl.textContent = existing ? `${existing} ${text}` : text;
  inputEl.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: text }));
  return true;
}

/** Chinese decision prompts and explicit choice offers; kept broad enough for headings. */
export const DECISION_HEADER_REGEX = /(?:请(?:您)?(?:拍板|指示|决定|选择|决策)|拍板|选择方案)/i;

/**
 * Paragraph-level decision prompt shapes.
 * English bare words are intentionally absent: only bounded/contextual forms count.
 * Source: amlyczz/dsh-agy-link PR #416 (src/client/decisions.ts @@ -111).
 */
export const PROMPT_PARA_DECISION_RE = /(?:your\s+decision|decision\s+(?:needed|required)|choose\s+(?:one|an|the|your|from)\b|(?:^|[\n\r])\s*(?:decision|next\s+steps?|choose)\s*(?:[::\-—]|$)|请(?:您)?(?:拍板|指示|决定|选择|决策)|拍板|选择方案)/i;

/**
 * Explanatory lead-ins that introduce a descriptive list, not a decision prompt.
 * Source: amlyczz/dsh-agy-link PR #416 (src/client/decisions.ts @@ -111).
 */
export const EXPLANATORY_LEAD_IN_RE = /(?:分为|分成|可分为|包含|包括|属于|两类|三类|几类|以下说明|fall\s+into|divided\s+into|categor(?:y|ies)|types?\s+of|consists?\s+of)/i;

/** True only for text that is a decision prompt, never an explanatory lead-in. */
export function isDecisionPromptPara(text: string): boolean {
  const normalized = text.trim();
  if (!normalized) return false;
  return PROMPT_PARA_DECISION_RE.test(normalized) && !EXPLANATORY_LEAD_IN_RE.test(normalized);
}

/** True when this element is a paragraph that itself opens a decision prompt. */
export function isInterveningPromptPara(el: Element | null): boolean {
  if (!el || el.tagName !== 'P') return false;
  return isDecisionPromptPara(el.textContent ?? '');
}

/**
 * True when a list is followed by another section marker, which means the list
 * is explanatory rather than the final decision block.
 * Source: amlyczz/dsh-agy-link PR #416 (src/client/decisions.ts @@ -334).
 */
export function hasSubsequentSection(list: Element): boolean {
  let sibling = list.nextElementSibling;
  while (sibling) {
    const tag = sibling.tagName;
    if (tag === 'HR' || tag === 'UL' || tag === 'OL' || /^H[1-6]$/.test(tag)) return true;
    sibling = sibling.nextElementSibling;
  }
  return false;
}

interface ExtractedOption {
  num?: string;
  title: string;
  fullText: string;
}

/** Extract numbered options or choice items from a decision list */
function extractOptionsFromList(container: HTMLElement): ExtractedOption[] {
  const options: ExtractedOption[] = [];
  const listItems = container.querySelectorAll('li');

  if (listItems.length > 0) {
    for (let i = 0; i < listItems.length; i++) {
      const li = listItems[i];
      if (!li) continue;
      const text = (li.textContent ?? '').trim();
      if (!text) continue;

      // Extract title: up to first colon, dash, or 60 chars
      const m = text.match(/^([0-9]+[、.．:]\s*)?(.*?)(?:[：:—\-·]|\n|$)/);
      const num = m?.[1]?.trim() ?? `${i + 1}.`;
      let title = m?.[2]?.trim() || text.slice(0, 50);
      if (title.length > 40) title = title.slice(0, 40) + '…';

      options.push({
        num,
        title,
        fullText: text,
      });
    }
  }

  return options;
}

/**
 * Scan DOM for decision prompts and mount interactive choice chips
 */
export function scanAndEnhanceDecisions(): void {
  if (typeof document === 'undefined') return;

  const markdownContainers = document.querySelectorAll<HTMLElement>('div[class*="_markdown_"], [data-markdown-variant]');
  for (let i = 0; i < markdownContainers.length; i++) {
    const container = markdownContainers[i];
    if (!container || container.dataset.agyDecisionsScanned === 'true') continue;

    // Check headings (h2, h3, h4, or strong paragraphs)
    const headings = container.querySelectorAll<HTMLElement>('h2, h3, h4, p > strong');
    for (let j = 0; j < headings.length; j++) {
      const heading = headings[j];
      if (!heading || heading.dataset.agyDecisionAttached === 'true') continue;

      const headingText = (heading.textContent ?? '').trim();
      if (!isDecisionPromptPara(headingText)) continue;

      // Find the list immediately following this heading
      let sibling = heading.nextElementSibling;
      let targetList: HTMLElement | null = null;
      while (sibling) {
        if (sibling.tagName === 'OL' || sibling.tagName === 'UL') {
          targetList = sibling as HTMLElement;
          break;
        }
        if (sibling.tagName === 'HR' || /^H[1-6]$/.test(sibling.tagName)) break;
        if (isInterveningPromptPara(sibling)) break;
        sibling = sibling.nextElementSibling;
      }

      if (!targetList) continue;
      if (hasSubsequentSection(targetList)) continue;

      const options = extractOptionsFromList(targetList);
      if (options.length === 0) continue;

      heading.dataset.agyDecisionAttached = 'true';

      // Build decision chip toolbar
      const box = document.createElement('div');
      box.className = 'agy-decision-container';

      const header = document.createElement('div');
      header.className = 'agy-decision-header';
      header.innerHTML = '<span>💬 点击选项快速填入：</span>';
      box.appendChild(header);

      const chips = document.createElement('div');
      chips.className = 'agy-decision-chips';

      for (const opt of options) {
        const chip = document.createElement('button');
        chip.type = 'button';
        chip.className = 'agy-decision-chip';
        chip.title = `点击填入: ${opt.fullText}`;

        const numSpan = document.createElement('span');
        numSpan.className = 'agy-decision-chip-num';
        numSpan.textContent = opt.num ?? '👉';

        const textSpan = document.createElement('span');
        textSpan.className = 'agy-decision-chip-text';
        textSpan.textContent = opt.title;

        chip.appendChild(numSpan);
        chip.appendChild(textSpan);

        chip.onclick = (e) => {
          e.stopPropagation();
          const cleanText = opt.fullText.replace(/^[0-9]+[、.．:]\s*/, '').trim();
          const insertPayload = `我选择 ${opt.num ? opt.num + ' ' : ''}${cleanText}`;
          insertTextIntoChatComposer(insertPayload);

          chip.classList.add('selected');
          setTimeout(() => chip.classList.remove('selected'), 1200);
        };

        chips.appendChild(chip);
      }

      box.appendChild(chips);
      targetList.parentNode?.insertBefore(box, targetList.nextSibling);
    }
  }
}

let decisionChipsDispose: (() => void) | null = null;

export function installDecisionChips(): () => void {
  if (typeof window === 'undefined' || typeof document === 'undefined') return () => {};
  // Same lifecycle contract as installImageEnhancer: a reload replaces the
  // observer instead of accumulating one per plugin load.
  decisionChipsDispose?.();
  injectStyles();

  const observer = new MutationObserver(() => {
    scanAndEnhanceDecisions();
  });

  const setup = () => {
    if (document.body) {
      observer.observe(document.body, { childList: true, subtree: true });
      scanAndEnhanceDecisions();
    }
  };

  if (document.readyState === 'loading') {
    window.addEventListener('DOMContentLoaded', setup, { once: true });
  } else {
    setup();
  }

  const dispose = (): void => {
    observer.disconnect();
    window.removeEventListener('DOMContentLoaded', setup);
    if (decisionChipsDispose === dispose) decisionChipsDispose = null;
  };
  decisionChipsDispose = dispose;
  return dispose;
}
