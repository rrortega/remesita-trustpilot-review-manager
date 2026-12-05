/**
 * Pure digit-distribution helper for segmented OTP inputs.
 * Distributes digits from `rawText` across a fixed-length digit array:
 * - If `rawText` contains `length` or more digits, fills from index 0.
 * - Otherwise writes sequentially starting at `startIndex`.
 */
export function applyOtpDigits(currentDigits, startIndex, rawText, length = 6) {
  const digits = Array.from({ length }, (_, idx) => {
    const ch = String(currentDigits?.[idx] ?? "").replace(/\D/g, "");
    return ch ? ch[0] : "";
  });
  const extracted = String(rawText ?? "").replace(/\D/g, "");
  if (!extracted) {
    if (startIndex >= 0 && startIndex < length) digits[startIndex] = "";
    return { digits, focusIndex: Math.max(0, Math.min(length - 1, startIndex)) };
  }

  let cursor = extracted.length >= length ? 0 : Math.max(0, Math.min(length - 1, startIndex));
  for (let i = 0; i < extracted.length && cursor < length; i += 1) {
    digits[cursor] = extracted[i];
    cursor += 1;
  }
  const focusIndex = Math.min(length - 1, cursor);
  return { digits, focusIndex };
}

/**
 * Bind keyboard, paste, focus, and autofill behavior to `.otp-digit` inputs inside `container`.
 */
export function bindOtpInputs(container, { length = 6 } = {}) {
  const inputs = Array.from(container?.querySelectorAll(".otp-digit") || []).slice(0, length);

  const readDigits = () => inputs.map((input) => String(input.value || "").replace(/\D/g, "").slice(0, 1));

  const syncDigits = (digits) => {
    inputs.forEach((input, idx) => {
      input.value = digits[idx] || "";
    });
  };

  const focusBox = (idx) => {
    const target = inputs[Math.max(0, Math.min(inputs.length - 1, idx))];
    if (target) {
      target.focus();
      target.select();
    }
  };

  inputs.forEach((input, index) => {
    input.addEventListener("focus", () => {
      input.select();
    });

    input.addEventListener("input", () => {
      const cleaned = String(input.value || "").replace(/\D/g, "");
      const current = readDigits();
      if (!cleaned) {
        current[index] = "";
        syncDigits(current);
        return;
      }
      const { digits, focusIndex } = applyOtpDigits(current, index, cleaned, inputs.length);
      syncDigits(digits);
      if (digits[index] || cleaned.length > 1) {
        focusBox(focusIndex);
      }
    });

    input.addEventListener("paste", (event) => {
      event.preventDefault();
      const pasted = event.clipboardData?.getData("text") || "";
      const extracted = pasted.replace(/\D/g, "");
      if (!extracted) return;
      const { digits, focusIndex } = applyOtpDigits(readDigits(), index, extracted, inputs.length);
      syncDigits(digits);
      focusBox(focusIndex);
    });

    input.addEventListener("keydown", (event) => {
      if (event.key === "Backspace") {
        const current = readDigits();
        if (current[index]) {
          event.preventDefault();
          current[index] = "";
          syncDigits(current);
          return;
        }
        if (index > 0) {
          event.preventDefault();
          current[index - 1] = "";
          syncDigits(current);
          focusBox(index - 1);
        }
        return;
      }
      if (event.key === "Delete") {
        event.preventDefault();
        const current = readDigits();
        current[index] = "";
        syncDigits(current);
        return;
      }
      if (event.key === "ArrowLeft") {
        event.preventDefault();
        if (index > 0) focusBox(index - 1);
        return;
      }
      if (event.key === "ArrowRight") {
        event.preventDefault();
        if (index < inputs.length - 1) focusBox(index + 1);
        return;
      }
      if (event.key === "Home") {
        event.preventDefault();
        focusBox(0);
        return;
      }
      if (event.key === "End") {
        event.preventDefault();
        focusBox(inputs.length - 1);
      }
    });
  });

  return {
    getValue() {
      return readDigits().join("");
    },
    isComplete() {
      return inputs.length === length && readDigits().every((digit) => /^\d$/.test(digit));
    },
    clear() {
      inputs.forEach((input) => {
        input.value = "";
      });
    },
    focusFirstEmpty() {
      const idx = readDigits().findIndex((digit) => !/^\d$/.test(digit));
      focusBox(idx === -1 ? 0 : idx);
    },
    setDisabled(disabled) {
      inputs.forEach((input) => {
        input.disabled = Boolean(disabled);
      });
    }
  };
}
