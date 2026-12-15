// Optional smoke test of the built capture window. Requires Playwright + Chromium;
// only the Tauri IPC boundary is simulated, never the user's desktop or clipboard.
// npm run build && node scripts/check-capture.cjs
const assert = require("node:assert/strict");
const path = require("node:path");
const { chromium } = require("playwright");

async function checkSettings(page) {
  await page.setViewportSize({ width: 540, height: 280 });
  await page.goto("https://notch.test/index.html");
  await page.getByTitle("Настройки", { exact: true }).click();
  const capture = page.getByRole("checkbox", { name: /PrintScreen/ });
  const save = page.getByRole("button", { name: "Сохранить", exact: true });
  await capture.check();
  assert.equal(await save.isEnabled(), true);
  const button = await save.boundingBox();
  assert.ok(button.y >= 0 && button.y + button.height <= 252, "Save not reachable after changing PrintScreen: " + JSON.stringify(button));
  await save.dblclick();
  await page.waitForFunction(() => window.saving);
  assert.equal(await capture.isDisabled(), true);
  assert.equal(await page.evaluate(() => window.calls.filter((cmd) => cmd === "save_settings").length), 1);
  await page.evaluate(() => window.saving.reject("Сочетание PrintScreen занято другой программой. " + "длинная-деталь-".repeat(8)));
  const problem = page.getByRole("alert");
  await problem.waitFor();
  assert.equal(await capture.isChecked(), true);
  assert.equal(await save.isEnabled(), true);
  const box = await problem.boundingBox();
  assert.ok(box.y >= 0 && box.y + box.height <= 252 && box.x >= 10 && box.x + box.width <= 530);
  await save.click();
  await page.evaluate(() => window.saving.resolve(window.saving.settings));
  await page.getByText("Сохранено", { exact: true }).waitFor();
  assert.equal(await save.isDisabled(), true);
  assert.equal(await capture.isEnabled(), true);
  console.log("Settings: Save stays visible; one request per click; error retains draft, retry succeeds");

  const saves = () => page.evaluate(() => window.calls.filter((cmd) => cmd === "save_settings").length);
  for (const [label, original, low, high] of [
    ["Скриншотов на полке", 30, 1, 100],
    ["Текстов в истории", 30, 5, 100],
    ["Через, секунд", 4, 1, 600],
  ]) {
    const field = page.getByRole("spinbutton", { name: label });
    const before = await saves();
    for (const value of ["", String(low - 1), "7.5", String(high + 1)]) {
      await field.fill(value);
      if (await save.isEnabled()) await save.click();
      assert.equal(await saves(), before, label + ": invalid limit reached the backend");
      assert.equal(await field.getAttribute("aria-invalid"), "true");
      assert.match(await problem.textContent(), new RegExp(low + ".*" + high));
      if (value === "") assert.equal(await field.inputValue(), "");
    }
    for (const value of [low, high]) {
      await field.fill(String(value));
      assert.ok(await save.isEnabled());
    }
    await field.fill(String(original));
    assert.equal(await save.isDisabled(), true);
  }
  await page.getByRole("spinbutton", { name: "Через, секунд" }).fill("");
  await page.getByRole("checkbox", { name: /Сворачивать в тонкую полосу/ }).uncheck();
  await save.click();
  assert.equal(await page.evaluate(() => window.saving.settings.idleSeconds), 4);
  await page.evaluate(() => window.saving.resolve(window.saving.settings));
  await page.getByText("Сохранено", { exact: true }).waitFor();
  console.log("Settings: empty, out-of-range and fractional limits cannot prune the shelf or history");

  const persist = page.getByRole("checkbox", { name: /Хранить историю текста/ });
  await persist.check();
  await save.click();
  await page.evaluate(() => window.saving.resolve(window.saving.settings));
  await page.getByText("Сохранено", { exact: true }).waitFor();
  await persist.uncheck();
  await save.click();
  await page.evaluate(() => window.saving.resolve(window.saving.settings, "Не удалось удалить файл истории."));
  await problem.waitFor();
  assert.match(await problem.textContent(), /сохранены.*не удалось удалить файл истории/i);
  assert.equal(await persist.isChecked(), false);
  assert.equal(await save.isEnabled(), true, "Cannot retry the refused cleanup without changing settings");
  await save.click();
  assert.equal(await page.evaluate(() => window.saving.settings.persistTextHistory), false);
  await page.evaluate(() => window.saving.resolve(window.saving.settings));
  await page.getByText("Сохранено", { exact: true }).waitFor();
  assert.equal(await problem.count(), 0);
  assert.equal(await save.isDisabled(), true);
  console.log("Settings: partial save is visible, history remains disabled and cleanup can be retried");

  // Desired PrintScreen binding on disk, refused by the native registrar.
  await page.goto("https://notch.test/index.html?conflict=1");
  const gear = page.getByTitle(/^Настройки/);
  await gear.waitFor();
  assert.match(await gear.getAttribute("title"), /клавиш/, "Startup conflict is only logged");
  assert.ok(await gear.evaluate((el) => el.classList.contains("badge-dot")));
  await gear.click();
  assert.ok(await capture.isChecked(), "A conflict must not overwrite the saved preference");
  assert.match(await problem.textContent(), /PrintScreen/);
  assert.equal(await saves(), 0);
  await page.getByRole("spinbutton", { name: "Через, секунд" }).fill("12");
  await save.click();
  await page.evaluate(() => window.saving.resolve(window.saving.settings));
  assert.match(await problem.textContent(), /PrintScreen/, "Unrelated settings must not clear the warning");
  await gear.click();
  await gear.click();
  assert.match(await problem.textContent(), /PrintScreen/);
  await capture.uncheck();
  await save.click();
  await page.evaluate(() => { window.hotkeyStatus(null); window.saving.resolve(window.saving.settings); });
  await page.getByText("Сохранено", { exact: true }).waitFor();
  assert.equal(await problem.count(), 0);
  assert.equal(await gear.getAttribute("title"), "Настройки");
  assert.equal(await gear.evaluate((el) => el.classList.contains("badge-dot")), false);
  await page.evaluate(() => window.updateStatus({ state: "ready", version: "test" }));
  await page.getByTitle("Настройки — есть обновление", { exact: true }).waitFor();
  await page.evaluate(() => window.hotkeyStatus("Не назначено: PrintScreen"));
  await page.getByTitle(/есть обновление.*клавиш/).waitFor();
  await page.evaluate(() => window.hotkeyStatus(null));
  await page.getByTitle("Настройки — есть обновление", { exact: true }).waitFor();
  assert.ok(await gear.evaluate((el) => el.classList.contains("badge-dot") && !el.classList.contains("hotkey-issue")));
  console.log("Shortcuts: startup conflict visible without changing settings; warning tracks registration only");
}

async function checkStartup(page) {
  await page.goto("https://notch.test/index.html?delayed");
  await page.waitForFunction(() => window.snapshotReady && window.updateReady);
  await page.evaluate(() => {
    window.testEvent("texts", []);
    window.testEvent("shelf", [{ id: "new", width: 320, height: 180, thumb: document.createElement("canvas").toDataURL(),
      path: "new.png", thumb_path: "new.thumb.png", created_at: 1 }]);
    window.testEvent("files", [{ id: 1, name: "Новый", path: "test/fixture", size: 1, addedAt: 1 }]);
    window.testEvent("island", { mode: "compact", tab: "clipboard", focus: false });
    window.updateStatus({ state: "ready", version: "synthetic" });
    window.snapshotReady();
    window.updateReady();
  });
  await page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))));
  assert.equal(await page.locator(".full").count(), 0, "Late startup response reopened the panel");
  await page.evaluate(() => window.testEvent("island", { mode: "open", tab: "clipboard", focus: false }));
  await page.getByTitle("Настройки — есть обновление", { exact: true }).waitFor();
  await page.locator(".full:not(.opening) .tabs").waitFor();
  assert.equal(await page.getByText("Старый текст").count(), 0, "Late snapshot restored removed clipboard text");
  assert.equal(await page.locator(".tab").filter({ hasText: "Файлы" }).locator(".tab-count").count(), 1);
  await page.getByRole("button", { name: /Полка/ }).first().click();
  await page.locator(".tile[data-drop=new]").waitFor();
  console.log("Startup: late data cannot restore cleared history, erase incoming items, reopen or lose an update badge");
}

async function checkHistory(page) {
  await page.goto("https://notch.test/index.html");
  await page.getByTitle("Настройки", { exact: true }).waitFor();
  const search = page.getByPlaceholder("Поиск", { exact: true });
  const entries = (ids) => page.evaluate((ids) => window.testEvent("texts",
    ids.map((id) => ({ id, text: "Текст " + id, copied_at: id, pinned: false }))
  ), ids);
  const hotkey = () => page.evaluate(() => window.testEvent("island", { tab: "clipboard", mode: "open", focus: true }));
  const pasted = () => page.evaluate(() => window.pasted);
  await entries([30, 20, 10]);
  await hotkey();
  await page.waitForFunction(() => document.activeElement?.placeholder === "Поиск");
  await search.press("ArrowDown");
  assert.equal(await page.locator(".clip.selected .clip-text").textContent(), "Текст 20");
  await entries([40, 30, 20, 10]);
  await page.getByText("Текст 40", { exact: true }).waitFor();
  await search.press("Enter");
  assert.deepEqual(await pasted(), [20], "Live update retargeted the selected clipboard entry");
  await entries([50, 40, 30, 10]);
  await page.getByText("Текст 20", { exact: true }).waitFor({ state: "detached" });
  await search.press("Enter");
  assert.deepEqual(await pasted(), [20], "A vanished row must not paste its replacement");
  assert.equal(await page.locator(".clip.selected").count(), 0);
  await search.press("ArrowDown");
  await search.press("Enter");
  assert.deepEqual(await pasted(), [20, 50]);
  await search.fill("10");
  await search.press("Enter");
  await search.press("Escape");
  await search.press("Enter");
  await search.press("ArrowDown");
  await hotkey();
  await page.waitForFunction(() => document.querySelector(".clip.selected .clip-text")?.textContent === "Текст 50");
  await entries([60, 50, 40, 30, 10]);
  await page.getByText("Текст 60", { exact: true }).waitFor();
  await search.dispatchEvent("keydown", { key: "Enter", isComposing: true });
  await search.press("Enter");
  assert.deepEqual(await pasted(), [20, 50, 10, 50, 50]);
  console.log("History: reordering preserves the target; removing it requires a fresh selection");

  await page.evaluate(() => { window.refuseHistory = true; });
  const row = page.locator(".clip").filter({ hasText: "Текст 60" });
  const alert = page.getByRole("alert");
  for (const [button, action] of [
    [row.getByTitle(/^Закрепить/), "pin_entry"],
    [row.getByTitle("Удалить из истории"), "remove_entry"],
    [page.getByRole("button", { name: "Очистить", exact: true }), "clear_entries"],
  ]) {
    await row.hover();
    await button.click();
    await page.waitForFunction((action) => document.querySelector(".toast")?.textContent?.endsWith(action), action);
    assert.match(await alert.textContent(), /Не удалось обновить историю/);
  }
  assert.deepEqual(await pasted(), [20, 50, 10, 50, 50]);
  console.log("History: pin, delete and clear failures reach the user without a paste");

  const clear = page.getByRole("button", { name: "Очистить", exact: true });
  const pin = { id: 77, text: "Закреплённая запись", copied_at: 77, pinned: true };
  await page.evaluate((pin) => window.testEvent("texts", [pin]), pin);
  await page.getByText(pin.text, { exact: true }).waitFor();
  assert.equal(await clear.isDisabled(), true, "Clear remained clickable even though every text was pinned");
  await page.evaluate((pin) => window.testEvent("texts", [pin, { ...pin, id: 78, text: "Другой текст", pinned: false }]), pin);
  await page.getByText("Другой текст", { exact: true }).waitFor();
  assert.equal(await clear.isEnabled(), true);
  assert.match(await clear.getAttribute("title"), /незакреплённые/);
  console.log("Clipboard: no empty clear command for pinned-only history; a normal item re-enables it");
}

async function checkTranslation(page) {
  await page.goto("https://notch.test/index.html");
  await page.getByRole("button", { name: "Перевод", exact: true }).click();
  const field = page.locator(".translate textarea");
  const copy = page.getByTitle("Скопировать перевод");
  const paste = page.getByTitle("Вставить перевод туда, где стоит курсор");
  const preview = page.locator(".result-text");
  const start = async (text) => {
    await field.fill(text);
    await field.press("Control+Enter");
    await page.waitForFunction((text) => window.pendingTranslation?.text === text, text);
  };
  const complete = (text) => page.evaluate((text) => {
    window.pendingTranslation.resolve({ text, from: "ru", to: "en", provider: "google" });
    return new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)));
  }, text);
  await start("Один");
  await field.fill("");
  await complete("One");
  assert.equal(await copy.isDisabled(), true, "Clearing the field allowed a late translation to be copied");
  assert.equal(await preview.textContent(), "Перевод");
  await start("Два");
  await complete("Two");
  await copy.click();
  await start("Три");
  assert.equal(await preview.textContent(), "Two", "Keep the previous result as a dim preview");
  assert.equal(await paste.isDisabled(), true);
  await preview.click();
  await field.fill("Четыре");
  await complete("Three");
  assert.equal(await copy.isDisabled(), true);
  assert.equal(await preview.textContent(), "Two", "A stale answer replaced the dim preview");
  await page.waitForFunction(() => window.pendingTranslation?.text === "Четыре");
  await complete("Four");
  await paste.click();
  assert.deepEqual(await page.evaluate(() => window.transfers), [["copy_text", "Two"], ["paste_text", "Four"]]);
  console.log("Translation: clear and new typing invalidate old replies; dim preview cannot copy or paste");

  const read = async () => {
    await page.getByTitle("Вставить из буфера").click();
    await page.waitForFunction(() => window.pendingRead);
  };
  const finishRead = (text) => page.evaluate((text) => {
    window.pendingRead(text);
    window.pendingRead = null;
    return new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)));
  }, text);
  await read();
  await field.fill("Вручную");
  await finishRead("Запоздалый текст");
  assert.equal(await field.inputValue(), "Вручную", "Late clipboard text overwrote typing");
  await page.waitForFunction(() => window.pendingTranslation?.text === "Вручную");
  await complete("By hand");
  await read();
  await page.getByRole("button", { name: "Полка", exact: true }).click();
  await page.locator(".translate").waitFor({ state: "detached" });
  await finishRead("Уже закрыто");
  assert.equal(await page.evaluate(() => window.pendingTranslation.text), "Вручную", "A closed tab translated clipboard text");
  await page.getByRole("button", { name: "Перевод", exact: true }).click();
  await read();
  await finishRead("Пять");
  await page.waitForFunction(() => window.pendingTranslation?.text === "Пять");
  await complete("Five");
  assert.equal(await preview.textContent(), "Five");
  console.log("Clipboard read: late payload cannot overwrite typing or request translation after leaving the tab");

  await read();
  await finishRead(null);
  const warning = page.getByRole("alert");
  await warning.waitFor();
  assert.match(await warning.textContent(), /доступного текста/);
  await page.evaluate(() => { window.refuseClipboard = true; });
  for (const [control, action] of [[copy, /скопировать/], [paste, /вставить/]]) {
    await control.click();
    assert.match(await warning.textContent(), action);
    assert.equal(await field.inputValue(), "Пять");
    assert.equal(await preview.textContent(), "Five");
    assert.equal(await copy.locator(".pop").count(), 0);
  }
  await page.evaluate(() => { window.refuseClipboard = false; });
  await preview.click();
  await copy.locator(".pop").waitFor();
  assert.equal(await warning.count(), 0);
  assert.deepEqual(await page.evaluate(() => window.transfers.at(-1)), ["copy_text", "Five"]);
  console.log("Translation: clipboard errors stay visible, retain the result and clear on successful retry");

  await page.goto("https://notch.test/index.html");
  await page.getByRole("button", { name: "Перевод", exact: true }).click();
  await field.fill("Личный черновик");
  await page.getByRole("button", { name: "Полка", exact: true }).click();
  await field.waitFor({ state: "detached" });
  const requests = () => page.evaluate(() => window.calls.filter((c) => c === "translate").length);
  assert.equal(await requests(), 0);
  const hotkey = (text) => page.evaluate((text) => {
    window.testEvent("translate-request", { text, focus: true });
    window.testEvent("island", { mode: "open", tab: "translate", focus: true });
  }, text);
  await hotkey("");
  await page.waitForFunction(() => document.activeElement === document.querySelector(".translate textarea"));
  assert.equal(await field.inputValue(), "Личный черновик");
  assert.equal(await requests(), 0, "Empty hotkey sent a previous draft for translation");
  await hotkey("Новый запрос");
  await page.waitForFunction(() => window.pendingTranslation?.text === "Новый запрос");
  assert.equal(await requests(), 1);
  console.log("Translation hotkey: empty input restores focus without submitting a previous draft");

  await page.evaluate(() => window.pendingTranslation.resolve({ text: "New request", from: "ru", to: "en", provider: "google" }));
  await page.getByText("New request", { exact: true }).waitFor();
  await page.getByTitle("Настройки", { exact: true }).click();
  await page.getByRole("combobox", { name: "Сервис" }).selectOption("deepl");
  await page.getByRole("button", { name: "Сохранить", exact: true }).click();
  await page.waitForFunction(() => window.saving);
  await page.evaluate(() => window.saving.resolve(window.saving.settings));
  await page.getByText("Сохранено", { exact: true }).waitFor();
  await page.getByRole("button", { name: "Перевод", exact: true }).click();
  assert.equal(await field.inputValue(), "Новый запрос");
  assert.equal(await copy.isDisabled(), true, "The previous service result could be copied under a new provider");
  assert.equal(await page.getByText("New request", { exact: true }).count(), 0);
  assert.equal(await requests(), 1, "Changing services submitted a draft automatically");
  await field.press("Control+Enter");
  await page.waitForFunction(() => window.calls.filter((c) => c === "translate").length === 2);
  await page.evaluate(() => window.pendingTranslation.resolve({ text: "Current result", from: "ru", to: "en", provider: "deepl" }));
  await page.getByText("Current result", { exact: true }).waitFor();
  assert.equal(await copy.isEnabled(), true);
  console.log("Translation service change: keep source, hide old result, wait for explicit retranslation");
}

async function checkFiles(page) {
  await page.goto("https://notch.test/index.html");
  await page.getByRole("button", { name: "Файлы", exact: true }).waitFor();
  await page.evaluate(() => window.testEvent("files", [
    { id: 1, name: "Кадр", path: "test/synthetic.png", size: 1, addedAt: 1, isDir: false, missing: false },
  ]));
  await page.getByRole("button", { name: /Файлы/ }).first().click();
  const file = page.locator(".file").first();
  const pointer = (type, id, x, buttons) => file.dispatchEvent(type, {
    pointerId: id, button: 0, buttons, clientX: x, clientY: 50,
  });
  const transfers = () => page.evaluate(() => window.calls.filter((c) => ["files_open", "plugin:drag|start_drag"].includes(c)));
  await pointer("pointerdown", 1, 20, 1);
  await pointer("pointercancel", 1, 20, 0);
  await pointer("pointerup", 1, 20, 0);
  await pointer("pointerdown", 2, 20, 1);
  await pointer("pointercancel", 2, 20, 0);
  await pointer("pointermove", 2, 60, 0);
  await pointer("pointerdown", 3, 20, 1);
  await pointer("pointermove", 4, 60, 1);
  await pointer("pointermove", 3, 60, 0);
  assert.deepEqual(await transfers(), [], "An interrupted press opened or started dragging a file");
  await file.click();
  await pointer("pointerdown", 5, 20, 1);
  await pointer("pointermove", 5, 60, 1);
  await pointer("pointerup", 5, 60, 0);
  assert.deepEqual(await transfers(), ["files_open", "plugin:drag|start_drag"]);
  console.log("Files: cancelled and unrelated pointers ignored, regular click and drag dispatched once");
}

async function checkShelf(page) {
  await page.setViewportSize({ width: 720, height: 480 });
  await page.goto("https://notch.test/index.html");
  await page.getByRole("button", { name: "Полка", exact: true }).waitFor();
  const supply = (ids) => page.evaluate((ids) => {
    const thumb = document.createElement("canvas").toDataURL();
    window.testEvent("shelf", ids.map(([id, group]) => ({
      id, group, width: 320, height: 180, created_at: Date.now(), thumb, path: id + ".png", thumb_path: id + ".thumb.png",
    })));
  }, ids);
  await supply([["a"], ["b"]]);
  const tile = page.locator(".tile[data-drop=a]");
  await tile.hover();
  await page.evaluate(() => { window.holdProjects = true; });
  await tile.getByTitle("В проект Papka…").click();
  await page.waitForFunction(() => window.finishProjects);
  const caption = page.getByRole("textbox", { name: "Подпись записи" });
  const owned = await caption.evaluate((el) => document.activeElement === el);
  await page.keyboard.press("Escape");
  await page.evaluate(() => { window.holdProjects = false; window.finishProjects(); });
  await page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))));
  assert.deepEqual([owned, await page.locator(".papka-send").count(), await page.evaluate(() => window.calls.includes("close_island"))],
    [true, 0, false], "Escape must dismiss only the picker while projects load");
  await page.evaluate(() => { window.holdProjects = true; window.finishProjects = null; });
  await tile.hover();
  await tile.getByTitle("В проект Papka…").click();
  await page.waitForFunction(() => window.finishProjects);
  await caption.fill("Моя подпись");
  const close = page.getByRole("button", { name: "Закрыть", exact: true });
  await close.focus();
  await page.evaluate(() => { window.holdProjects = false; window.finishProjects(); });
  await page.locator(".papka-project.active").waitFor();
  assert.equal(await close.evaluate((el) => document.activeElement === el), true, "Late load stole control focus");
  assert.equal(await caption.inputValue(), "Моя подпись");
  await close.press("Enter");
  console.log("Project picker: caption focused on entry, Escape during loading and late responses respect focus");
  await tile.hover();
  const transitions = () => page.evaluate(() => window.calls.filter((cmd) => ["open_editor", "shelf_group"].includes(cmd)));
  await tile.dispatchEvent("pointerdown", { button: 0, buttons: 1, pointerId: 7 });
  await tile.dispatchEvent("pointerup", { button: 0, pointerId: 8 });
  await tile.dispatchEvent("pointercancel", { pointerId: 7 });
  const other = page.locator(".tile[data-drop=b]");
  const placeOver = async () => {
    await tile.hover();
    const next = await other.boundingBox();
    await page.mouse.down();
    await page.mouse.move(next.x + next.width / 2, next.y + next.height / 2, { steps: 8 });
    await page.locator(".tile.drop-hot").waitFor();
  };
  await placeOver();
  await page.locator(".shelf-wrap").dispatchEvent("lostpointercapture", { pointerId: await page.evaluate(() => window.pointer) });
  await page.mouse.up();
  assert.deepEqual(await transitions(), [], "Unrelated pointer opened the editor or lost drag grouped items");
  assert.equal(await page.locator(".drag-ghost").count(), 0);
  await tile.click();
  await placeOver();
  await page.mouse.up();
  assert.deepEqual(await transitions(), ["open_editor", "shelf_group"]);
  console.log("Shelf: lost capture clears the drag ghost, only a completed drag groups pictures");
  await tile.hover();
  await page.evaluate(() => { window.retried = []; window.longCopyError = true; });
  await tile.getByTitle("Копировать").click();
  const toast = page.locator(".toast");
  await toast.waitFor();
  const alert = await toast.evaluate((el) => ({
    role: el.getAttribute("role"), overflow: el.scrollWidth - el.clientWidth,
    covers: el.clientHeight > el.parentElement.clientHeight / 2,
    scroll: getComputedStyle(el).overflowY,
  }));
  assert.deepEqual(alert, { role: "alert", overflow: 0, covers: false, scroll: "auto" });
  await page.evaluate(() => { window.longCopyError = false; });
  await tile.getByTitle("Копировать").click();
  await tile.locator(".pop").waitFor();
  assert.equal(await toast.count(), 0);
  console.log("Shelf: long errors stay in the window; successful retry clears the warning");

  await tile.getByTitle("Удалить", { exact: true }).click();
  await page.getByRole("alert").filter({ hasText: "Не удалось удалить снимок" }).waitFor();
  assert.equal(await tile.count(), 1);
  await page.getByTitle("Удалить скриншоты вне групп").click();
  await page.getByRole("alert").filter({ hasText: "Не все снимки удалены" }).waitFor();
  await supply([["a", "group"], ["b", "group"]]);
  const group = page.locator(".tile.group");
  await group.hover();
  await group.getByTitle("Удалить группу").click();
  await page.getByRole("alert").filter({ hasText: "Часть группы не удалена" }).waitFor();
  assert.equal(await group.count(), 1);
  console.log("Shelf: failures on deleting an item, loose shots or a group are visible");

  await supply([["a"], ["b"]]);
  await group.waitFor({ state: "detached" });
  await page.evaluate(() => {
    window.projectTransfers = [];
    window.testEvent("texts", [{ id: 7, text: "Проверка", copied_at: 1, pinned: false }]);
    window.testEvent("files", [{ id: 8, name: "Файл", path: "test/item", size: 1, addedAt: 1, isDir: false, missing: false }]);
  });
  for (const [name, row] of [["Полка", ".tile[data-drop=a]"], ["Буфер", ".clip"], ["Файлы", ".file"]]) {
    await page.locator(".tab").filter({ hasText: name }).click();
    const source = page.locator(row).first();
    await source.hover();
    await source.getByTitle(/В проект Papka/).click();
    await page.getByRole("button", { name: "Отправить", exact: true }).click();
    await page.locator(".papka-send").waitFor({ state: "detached" });
  }
  assert.deepEqual(await page.evaluate(() => window.projectTransfers), [
    ["papka_send_shelf", "a", "a", "A/_Входящие"],
    ["papka_send_text", "Проверка", "a", "A/_Входящие"],
    ["papka_send_file", 8, "a", "A/_Входящие"],
  ]);
  console.log("Projects: shelf, history and files include the displayed inbox with the selected project ID");
}

async function checkEditor(page) {
  const open = async () => {
    await page.goto("https://notch.test/index.html?editor=a");
    await page.waitForFunction(() => window.calls.includes("editor_show"));
  };
  await page.setViewportSize({ width: 640, height: 420 });
  await open();
  const copy = page.getByTitle("Копировать результат (Ctrl+C)");
  await page.evaluate(() => { window.failSave = true; });
  await copy.click();
  const status = page.locator(".ed-status:not(.dim)");
  await status.waitFor();
  const state = await status.evaluate((el) => ({
    color: getComputedStyle(el).color, right: el.getBoundingClientRect().right,
    clipped: el.scrollWidth > el.clientWidth, role: el.getAttribute("role"),
  }));
  assert.ok(state.right <= 640 && !state.clipped && state.role === "alert", JSON.stringify(state));
  const save = await page.getByRole("button", { name: "Сохранить", exact: true }).boundingBox();
  assert.ok(save.x + save.width <= 640 && save.y + save.height <= 420);
  await page.evaluate(() => { window.failSave = false; });
  await copy.click();
  await page.getByText("Скопировано в буфер").waitFor();
  assert.equal(await status.getAttribute("role"), "status");
  assert.notEqual(await status.evaluate((el) => getComputedStyle(el).color), state.color);
  console.log("Editor: failure visible and distinct from success at 640×420; retry succeeds");

  await page.setViewportSize({ width: 1280, height: 720 });
  await open();
  const canvas = page.locator(".ed-canvas");
  await page.getByTitle("Обрезать (C)").click();
  const bounds = await canvas.boundingBox();
  const drag = async (delta = 0) => {
    await page.mouse.move(bounds.x + 60, bounds.y + 40);
    await page.mouse.down();
    await page.mouse.move(bounds.x + 180 + delta, bounds.y + 130, { steps: 3 });
  };
  const sizes = () => page.evaluate(() => window.saved);
  await drag();
  await page.keyboard.press("Control+c");
  await page.keyboard.press("Control+s");
  await page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))));
  assert.deepEqual(await sizes(), [], "Unfinished editor crop exported the entire screenshot");
  await page.mouse.up();
  await page.getByText("120×90", { exact: true }).waitFor();
  await page.evaluate(() => { window.slowOutput = true; });
  await page.keyboard.press("Control+c");
  await page.waitForFunction(() => window.finishOutput);
  await page.keyboard.press("Control+c");
  await page.keyboard.press("Control+s");
  await page.evaluate(() => { window.slowOutput = false; window.finishOutput(); });
  await page.getByText("Скопировано в буфер").waitFor();
  assert.deepEqual(await sizes(), [[120, 90]], "Hotkeys duplicated an output in progress");
  await drag(50);
  await canvas.dispatchEvent("pointercancel", { pointerId: await page.evaluate(() => window.pointer) });
  await page.mouse.up();
  await page.keyboard.press("Control+s");
  await page.waitForFunction(() => window.calls.includes("plugin:window|close"));
  assert.deepEqual(await sizes(), [[120, 90], [120, 90]]);
  console.log("Editor: no output mid-crop; export once at 120×90; cancellation keeps the prior crop");

  await open();
  await page.getByTitle("Распознать и перевести").click();
  await page.waitForFunction(() => window.ocr);
  await page.evaluate(() => window.ocr.resolve({ text: "Распознано" }));
  await page.waitForFunction(() => window.pendingTranslation);
  await page.evaluate(() => window.pendingTranslation.resolve({ text: "Recognized", from: "ru", to: "en", provider: "google" }));
  const translation = page.locator(".ed-translation");
  await translation.waitFor();
  // A synthetic event exercises dispatch without touching the OS clipboard.
  const textCopy = () => translation.evaluate((el) => el.dispatchEvent(new KeyboardEvent("keydown", {
    code: "KeyC", key: "c", ctrlKey: true, bubbles: true, cancelable: true,
  })));
  await translation.evaluate((el) => window.getSelection().selectAllChildren(el));
  assert.equal(await textCopy(), true, "Editor intercepted Ctrl+C on selected translation text");
  await translation.evaluate(() => window.getSelection().removeAllRanges());
  assert.equal(await textCopy(), false);
  await page.waitForFunction(() => window.saved.length);
  assert.deepEqual(await sizes(), [[320, 180]]);
  const ocr = page.locator(".ed-ocr");
  const copyTranslation = page.getByRole("button", { name: "Копировать перевод" });
  await ocr.fill("Вторая строка");
  const unsafe = [];
  if (await copyTranslation.isEnabled()) unsafe.push("prior translation available on edit");
  await page.waitForFunction(() => window.pendingTranslation?.text === "Вторая строка");
  await ocr.fill("");
  await page.evaluate(() => window.pendingTranslation.resolve({ text: "Second line", from: "ru", to: "en", provider: "google" }));
  await page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))));
  if (await translation.count() || await copyTranslation.count()) unsafe.push("late translation after clear");
  assert.deepEqual(unsafe, []);
  await ocr.fill("Проверка");
  await page.locator(".ed-panel").getByRole("button", { name: "Перевести", exact: true }).click();
  await page.waitForFunction(() => window.pendingTranslation?.text === "Проверка");
  await page.evaluate(() => window.pendingTranslation.resolve({ text: "Check", from: "ru", to: "en", provider: "google" }));
  await copyTranslation.click();
  assert.deepEqual(await page.evaluate(() => window.transfers), [["copy_text", "Check"]]);
  console.log("Editor text: typing disables stale translation, clearing rejects late reply; current result can be copied");

  const rotate = page.getByTitle("Повернуть вправо");
  await rotate.press("Space");
  assert.equal(await rotate.evaluate((el) => getComputedStyle(el).outlineWidth), "2px");
  await page.waitForFunction(() => document.querySelector(".ed-canvas").width === 180);
  console.log("Editor keyboard: selected text keeps Ctrl+C, unfocused copy exports, Space activates a button");

  const another = (id) => page.evaluate((id) => window.testEvent("editor-open", id), id);
  const shows = (n) => page.waitForFunction((n) => window.calls.filter((c) => c === "editor_show").length >= n, n);
  const settle = () => page.evaluate(() => new Promise((done) => {
    let left = 8;
    const frame = () => --left ? requestAnimationFrame(frame) : done();
    requestAnimationFrame(frame);
  }));
  await open();
  await page.getByTitle("Обрезать (C)").click();
  await another("slow");
  await page.waitForFunction(() => window.pendingLoad);
  await page.keyboard.press("Control+c");
  await drag();
  await another("b");
  await shows(2);
  await page.mouse.up();
  assert.deepEqual(await sizes(), [], "Old image exported while a different one was requested");
  await copy.click();
  await page.waitForFunction(() => window.saved.length);
  assert.deepEqual(await sizes(), [[240, 180]], "Old gesture became part of the new image");
  await page.evaluate(() => window.pendingLoad());
  await settle();
  const failures = [];
  if (await canvas.evaluate((el) => el.width) !== 240) failures.push("late image replaced newer selection");
  if (await page.evaluate(() => window.calls.filter((c) => c === "editor_show").length) !== 2) failures.push("late image stole focus");
  await open();
  await page.evaluate(() => { window.slowOutput = true; });
  await page.keyboard.press("Control+s");
  await page.waitForFunction(() => window.finishOutput);
  await another("b");
  await shows(2);
  await page.evaluate(() => window.finishOutput());
  await settle();
  if (await page.evaluate(() => window.calls.includes("plugin:window|close"))) failures.push("old save closed next image");
  await open();
  await page.getByTitle("Распознать и перевести").click();
  await page.waitForFunction(() => window.ocr);
  await another("b");
  await shows(2);
  await page.evaluate(() => window.ocr.resolve({ text: "Предыдущий кадр" }));
  await settle();
  if (await page.evaluate(() => window.calls.includes("translate"))) failures.push("old OCR requested translation after switch");
  assert.deepEqual(failures, []);
  assert.ok(await copy.isEnabled());
  await copy.click();
  await page.waitForFunction(() => window.saved.length);
  assert.deepEqual(await sizes(), [[240, 180]]);
  console.log("Editor: late load, save and OCR cannot replace, close or translate the new shot");

  await open();
  await page.evaluate(() => { window.failCopy = true; window.retried = []; });
  await page.keyboard.press("Control+s");
  await page.waitForFunction(() => window.saved.length);
  await settle();
  assert.equal(await page.evaluate(() => window.calls.includes("plugin:window|close")), false, "Editor closed on partial success");
  await page.getByRole("alert").filter({ hasText: /на полке/ }).waitFor();
  await page.keyboard.press("Control+s");
  await page.waitForFunction(() => window.retried.length === 1);
  assert.equal(await page.evaluate(() => window.calls.includes("plugin:window|close")), false);
  await page.evaluate(() => { window.failCopy = false; });
  await page.keyboard.press("Control+s");
  await page.waitForFunction(() => window.calls.includes("plugin:window|close"));
  assert.deepEqual(await sizes(), [[320, 180]]);
  assert.deepEqual(await page.evaluate(() => window.retried), ["shot-123", "shot-123"]);

  await open();
  await page.evaluate(() => { window.failCopy = true; window.retried = []; });
  await page.keyboard.press("Control+s");
  await page.getByRole("alert").filter({ hasText: /на полке/ }).waitFor();
  await rotate.click();
  await page.waitForFunction(() => document.querySelector(".ed-canvas").width === 180);
  await page.evaluate(() => { window.failCopy = false; });
  await page.keyboard.press("Control+s");
  await page.waitForFunction(() => window.calls.includes("plugin:window|close"));
  assert.deepEqual(await sizes(), [[320, 180], [180, 320]]);
  assert.deepEqual(await page.evaluate(() => window.retried), []);
  await open();
  await page.evaluate(() => { window.failCopy = true; window.retried = []; });
  await page.keyboard.press("Control+s");
  await page.getByRole("alert").filter({ hasText: /на полке/ }).waitFor();
  await page.evaluate(() => { window.failCopy = false; });
  await copy.click();
  await page.getByText("Скопировано в буфер").waitFor();
  assert.equal(await page.getByRole("button", { name: "Повторить копирование" }).count(), 0);
  await page.keyboard.press("Control+s");
  await page.waitForFunction(() => window.calls.includes("plugin:window|close"));
  assert.deepEqual(await page.evaluate(() => window.retried), ["shot-123"]);
  console.log("Editor save: retry clipboard only for the same revision, export changed picture normally");

  await page.setViewportSize({ width: 640, height: 420 });
  await open();
  await page.getByTitle("Распознать и перевести").click();
  await page.waitForFunction(() => window.ocr);
  await page.evaluate(() => window.ocr.resolve({ text: "Данные A" }));
  await page.waitForFunction(() => window.pendingTranslation);
  await page.evaluate(() => window.pendingTranslation.resolve({ text: "Data A", from: "ru", to: "en", provider: "google" }));
  await translation.waitFor();
  await rotate.click();
  const again = page.getByText("Распознать заново");
  await again.waitFor();
  const panelFits = () => page.locator(".ed-panel").evaluate((el) => {
    const visible = (child) => {
      const box = child.getBoundingClientRect();
      return box.right <= innerWidth && box.bottom <= innerHeight && child.scrollWidth <= child.clientWidth;
    };
    return [...el.querySelectorAll("button, .ed-panel-head, p.error")].every(visible);
  });
  assert.equal(await panelFits(), true, "Re-recognition clipped a panel control");
  await page.evaluate(() => { window.ocr = null; });
  await again.click();
  await page.waitForFunction(() => window.ocr);
  await page.evaluate(() => window.ocr.reject("Сбой распознавания: " + "а".repeat(250)));
  await page.locator(".ed-panel .error").waitFor();
  assert.equal(await panelFits(), true, "Long OCR error overflowed the editor");
  console.log("Editor at 640×420: re-recognition, close control and long OCR errors fit the panel");

  const staleOcr = [];
  const panelText = page.locator(".ed-panel").getByRole("button", { name: "Копировать", exact: true });
  const panelTranslate = page.locator(".ed-panel").getByRole("button", { name: "Перевести", exact: true });
  const checkBlocked = async (stage) => {
    if (await panelText.isEnabled() || await panelTranslate.isEnabled() || await translation.count()) staleOcr.push(stage);
  };
  await checkBlocked("previous text actionable after failed OCR");
  assert.equal(await page.getByRole("alert").count(), 1);
  assert.equal(await again.count(), 1, "The only recovery path hides and reopens the OCR panel");
  await again.click();
  await page.waitForFunction(() => window.calls.filter((c) => c === "ocr_png").length === 3);
  await page.evaluate(() => window.ocr.resolve({ text: "Повтор" }));
  await page.waitForFunction(() => document.querySelector(".ed-ocr")?.value === "Повтор");
  assert.equal(await page.getByRole("alert").count(), 0);
  assert.equal(await again.count(), 0);
  assert.equal(await panelText.isEnabled(), true);
  assert.equal(await page.evaluate(() => window.calls.filter((c) => c === "translate").length), 1);
  console.log("Editor OCR: visible one-click retry after a read error, no extra translation");
  await open();
  await page.getByTitle("Распознать и перевести").click();
  await page.waitForFunction(() => window.ocr);
  await rotate.click();
  await page.waitForFunction(() => document.querySelector(".ed-canvas").width === 180);
  await page.evaluate(() => window.ocr.resolve({ text: "Старые данные" }));
  await settle();
  if (await page.evaluate(() => window.calls.includes("translate"))) staleOcr.push("old text sent after rotation");
  assert.deepEqual(staleOcr, []);
  await again.click();
  await page.waitForFunction(() => window.calls.filter((c) => c === "ocr_png").length === 2);
  assert.equal(await ocr.isEditable(), false);
  await page.evaluate(() => window.ocr.resolve({ text: "Новые данные" }));
  await panelText.click();
  assert.deepEqual(await page.evaluate(() => window.transfers), [["copy_text", "Новые данные"]]);
  await rotate.click();
  await again.waitFor();
  await checkBlocked("previous text actionable after another rotation");
  assert.deepEqual(staleOcr, []);
  console.log("Editor OCR: stale text blocked across failure and rotation, no late translation, retry copies current only");

  await page.setViewportSize({ width: 1280, height: 720 });
  for (const action of ["rotate", "drag"]) {
    await open();
    await page.evaluate(() => { window.slowOutput = true; });
    await page.keyboard.press("Control+s");
    await page.waitForFunction(() => window.finishOutput);
    if (action === "rotate") {
      await rotate.click();
      await page.waitForFunction(() => document.querySelector(".ed-canvas").width === 180);
    } else {
      await page.getByTitle("Обрезать (C)").click();
      await drag();
    }
    await page.evaluate(() => { window.slowOutput = false; window.finishOutput(); });
    await settle();
    assert.equal(await page.evaluate(() => window.calls.includes("plugin:window|close")), false, action + " lost after a slow save");
    await page.getByRole("alert").filter({ hasText: /Новые правки/ }).waitFor();
    if (action === "drag") await page.mouse.up();
    await page.keyboard.press("Control+s");
    await page.waitForFunction(() => window.calls.includes("plugin:window|close"));
    assert.deepEqual(await sizes(), [[320, 180], action === "rotate" ? [180, 320] : [120, 90]]);
  }
  console.log("Editor save: a new rotation or gesture outlives the old write, second save uses latest pixels");

  await open();
  const placed = page.locator(".ed-selection");
  await page.evaluate(() => { window.refuseImage = true; });
  await page.keyboard.press("Control+v");
  await page.getByRole("alert").filter({ hasText: "нет доступной картинки" }).waitFor();
  assert.equal(await placed.count(), 0);
  assert.equal(await page.getByTitle("Отменить (Ctrl+Z)").isDisabled(), true);
  await page.evaluate(() => { window.refuseImage = false; });
  await page.keyboard.press("Control+v");
  await placed.waitFor();
  assert.equal(await page.getByRole("alert").count(), 0);
  console.log("Editor paste: protected clipboard refused without changing history, ordinary retry succeeds");
  const geometry = () => placed.boundingBox();
  const original = await geometry();
  for (const [target, event] of [[placed, "pointercancel"], [placed.locator(".ed-handle"), "lostpointercapture"]]) {
    const box = await target.boundingBox();
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await page.mouse.down();
    await page.mouse.move(box.x + box.width / 2 + 50, box.y + box.height / 2 + 30, { steps: 3 });
    await settle();
    assert.notDeepEqual(await geometry(), original);
    await target.dispatchEvent(event, { pointerId: await page.evaluate(() => window.pointer) });
    await page.mouse.up();
    await settle();
    assert.deepEqual(await geometry(), original, event + " committed a cancelled pasted-image edit");
  }
  await page.keyboard.press("Control+z");
  await placed.waitFor({ state: "detached" });
  assert.equal(await page.getByTitle("Отменить (Ctrl+Z)").isDisabled(), true);
  console.log("Editor gestures: cancelled motion and lost resize restore position without consuming Undo");

  await open();
  await page.evaluate(() => { window.holdImage = true; });
  await page.keyboard.press("Control+v");
  await page.waitForFunction(() => window.finishImage);
  await rotate.click();
  await page.waitForFunction(() => document.querySelector(".ed-canvas").width === 180);
  await page.evaluate(() => { window.holdImage = false; window.finishImage(); });
  await settle();
  await settle();
  assert.equal(await page.locator(".ed-canvas").evaluate((el) => el.width), 180, "Old paste reverted a newer rotation");
  await page.getByRole("alert").filter({ hasText: "Повторите вставку" }).waitFor();
  assert.equal(await page.locator(".ed-selection").count(), 0);
  await page.keyboard.press("Control+v");
  await page.locator(".ed-selection").waitFor();
  await page.keyboard.press("Control+c");
  await page.waitForFunction(() => window.saved.length);
  assert.deepEqual(await page.evaluate(() => window.saved), [[180, 320]]);
  console.log("Editor paste: a delayed reply cannot revert later edits; retry uses the rotated image");
}

async function check(browser) {
  const page = await browser.newPage({ viewport: { width: 1280, height: 720 } });
  page.setDefaultTimeout(5000);
  const errors = [];
  page.on("pageerror", (error) => {
    console.error(error.message);
    errors.push(error.message);
  });
  await page.route("**/*", (route) => {
    const { origin, pathname } = new URL(route.request().url());
    if (origin !== "https://notch.test" || !/^\/(index\.html|assets\/[\w.-]+)$/.test(pathname)) return route.abort();
    return route.fulfill({ path: path.join(__dirname, "..", "dist", pathname) });
  });
  await page.addInitScript(() => {
    const listeners = new Map();
    let nextId = 0;
    const emit = (event, payload) => {
      for (const [id, sub] of listeners) {
        if (sub.event === event) sub.handler({ event, id, payload });
      }
    };
    let frame = 0;
    const delayed = new URLSearchParams(location.search).has("delayed");
    const conflict = new URLSearchParams(location.search).has("conflict");
    window.hotkeyStatus = (payload) => emit("hotkey-status", payload);
    window.updateStatus = (payload) => emit("update", payload);
    window.animationMode = (animations) => emit("settings", { animations });
    window.testEvent = emit;
    window.pasted = [];
    window.calls = [];
    window.saved = [];
    window.addEventListener("pointerdown", (e) => { window.pointer = e.pointerId; }, true);
    window.reopen = () => emit("capture-open", null);
    window.__TAURI_EVENT_PLUGIN_INTERNALS__ = { unregisterListener: (_, id) => listeners.delete(id) };
    window.__TAURI_INTERNALS__ = {
      metadata: { currentWindow: { label: "editor" } },
      transformCallback: (handler) => handler,
      async invoke(cmd, args, options) {
        window.calls.push(cmd);
        switch (cmd) {
          case "plugin:event|listen":
            listeners.set(++nextId, args);
            return nextId;
          case "plugin:event|unlisten":
            return;
          case "get_settings":
            return { animations: true };
          case "snapshot":
            if (delayed) await new Promise((done) => { window.snapshotReady = done; });
            return {
              mode: "open", shelf: [], files: [], autostart: false, dataDir: "test",
              texts: delayed ? [{ id: 7, text: "Старый текст", copied_at: 7, pinned: false }] : [],
              hotkeyIssue: conflict ? "сочетание «PrintScreen» занято другой программой" : null,
              settings: {
                provider: "google", animations: true, capturePrintscreen: conflict, captureImages: true,
                hotkey: "Ctrl+Alt+T", historyHotkey: "Ctrl+Alt+B", shelfLimit: 30, textLimit: 30,
                idleThin: true, idleSeconds: 4, hideInFullscreen: true, filesShelf: true,
              },
            };
          case "update_info":
            if (delayed) await new Promise((done) => { window.updateReady = done; });
            return { version: "0.1.41", status: { state: "idle" }, hasPrevious: false };
          case "clipboard_text":
            return new Promise((resolve) => { window.pendingRead = resolve; });
          case "translate":
            return new Promise((resolve, reject) => { window.pendingTranslation = { text: args.text, resolve, reject }; });
          case "paste_text":
          case "copy_text":
            if (window.refuseClipboard) throw "Буфер занят";
            (window.transfers ??= []).push([cmd, args.text]);
            return;
          case "pin_entry":
          case "remove_entry":
          case "clear_entries":
            if (window.refuseHistory) throw "Не удалось обновить историю: " + cmd;
            return;
          case "paste_entry":
            window.pasted.push(args.id);
            return;
          case "begin_input":
          case "set_island_size":
            return;
          case "save_settings":
            return new Promise((resolve, reject) => {
              window.saving = { resolve: (settings, warning = null) => resolve({ settings, warning }), reject, settings: args.new };
            });
          case "capture_image": {
            const raw = new ArrayBuffer(8 + innerWidth * innerHeight * 4);
            new Uint32Array(raw, 0, 2).set([innerWidth, innerHeight]);
            new Uint8Array(raw, 8).fill(195);
            new Uint8Array(raw, 8, 4).set([++frame, 12, 32, 255]);
            return raw;
          }
          case "close_island":
            return;
          case "papka_projects":
            if (window.holdProjects) await new Promise((done) => { window.finishProjects = done; });
            if (window.longList) return {
              projects: Array.from({ length: 30 }, (_, n) => ({ id: "p" + n, name: "Проект " + n, inbox: n + "/_Входящие" })),
              active: "p29", last: null,
            };
            return {
              projects: [
                { id: "a", name: "Альфа", inbox: "A/_Входящие" },
                { id: "b", name: "Бета", inbox: "B/_Входящие" },
              ],
              active: "a", last: "b",
            };
          case "papka_send_shelf":
          case "papka_send_text":
          case "papka_send_file":
            window.projectTransfers.push([cmd, args.id ?? args.text, args.project, args.inbox]);
            return "Альфа";
          case "papka_send_capture":
            window.sent.push(options.headers["x-papka-project"]);
            window.presentedInbox = decodeURIComponent(options.headers["x-papka-inbox"]);
            if (window.offline) throw "Папка входящих проекта «Проект 29» недоступна: " + "очень-длинная-деталь-".repeat(10);
            return "Бета";
          case "end_input":
            return;
          case "ocr_png":
            return new Promise((resolve, reject) => { window.ocr = { resolve, reject }; });
          case "capture_show": {
            const canvas = document.querySelector(".cap-canvas");
            const sample = canvas.getContext("2d").getImageData(0, 0, 1, 1).data;
            window.correctFrame = sample[0] === frame && sample[3] === 255;
            return;
          }
          case "capture_close":
            if (window.failClose) throw "Ошибка скрытия окна";
            return;
          case "capture_text":
            if (window.failTextCopy) {
              const label = args.translate ? "Перевести" : "Текст";
              throw "Текст распознан, но не скопирован в буфер. Повторите «" + label + "».";
            }
            return;
          case "files_refresh":
          case "files_open":
          case "set_dragging":
          case "plugin:drag|start_drag":
            return;
          case "open_editor":
          case "shelf_group":
            return;
          case "shelf_remove":
            throw "Не удалось удалить снимок";
          case "shelf_clear":
            throw "Не все снимки удалены";
          case "shelf_remove_group":
            throw "Часть группы не удалена";
          case "shelf_copy":
            if (window.longCopyError) throw "Не удалось прочитать файл: " + "путь".repeat(170);
            window.retried.push(args.id);
            if (window.failCopy) throw "Буфер занят";
            return;
          case "shelf_image": {
            const image = document.createElement("canvas");
            image.width = args.id === "b" ? 240 : 320;
            image.height = 180;
            image.getContext("2d").fillRect(0, 0, image.width, image.height);
            const bytes = await (await new Promise((done) => image.toBlob(done, "image/png"))).arrayBuffer();
            if (args.id === "slow") await new Promise((done) => { window.pendingLoad = done; });
            return bytes;
          }
          case "clipboard_image": {
            if (window.holdImage) await new Promise((done) => { window.finishImage = done; });
            if (window.refuseImage) throw "В буфере обмена нет доступной картинки";
            const pixels = new ArrayBuffer(8 + 40 * 24 * 4);
            new Uint32Array(pixels, 0, 2).set([40, 24]);
            new Uint8Array(pixels, 8).fill(255);
            return pixels;
          }
          case "editor_show":
          case "plugin:window|close":
            return;
          case "editor_result": {
            const png = new DataView(args.buffer, args.byteOffset, args.byteLength);
            window.saved.push([png.getUint32(16), png.getUint32(20)]);
            if (window.slowOutput) await new Promise((done) => { window.finishOutput = done; });
            if (window.failSave && location.search.includes("editor=")) throw "Ошибка записи: " + "а".repeat(200);
            if (window.failSave) throw "Нет места на диске: " + "очень-длинное-имя-".repeat(4);
            if (window.failCopy && options.headers["x-notch-action"] === "copy") throw "Буфер занят";
            return window.failCopy ? "shot-123" : null;
          }
          default:
            throw Error("Unexpected command: " + cmd);
        }
      },
    };
  });

  const calls = () => page.evaluate(() => window.calls.filter((cmd) => !cmd.includes("|") && cmd !== "get_settings"));
  const waitFor = (cmd) => page.waitForFunction((name) => window.calls.includes(name), cmd);
  const reopen = async () => {
    await page.evaluate(() => { window.calls.length = 0; window.saved.length = 0; window.reopen(); });
    await page.waitForFunction(() => window.calls.includes("capture_show") || window.calls.includes("capture_close"));
    assert.deepEqual(await calls(), ["capture_image", "capture_show"]);
  };
  const select = async () => {
    await page.mouse.move(360, 120);
    await page.mouse.down();
    await page.mouse.move(780, 340, { steps: 3 });
    await page.mouse.up();
    await page.locator(".cap-bar").waitFor();
  };

  await checkSettings(page);
  await checkStartup(page);
  await checkHistory(page);
  await checkTranslation(page);
  await checkFiles(page);
  await checkShelf(page);
  await checkEditor(page);
  await page.setViewportSize({ width: 1280, height: 720 });
  await page.goto("https://notch.test/index.html?capture=1");
  await waitFor("capture_show");
  for (const outcome of ["resolve", "reject"]) {
    await select();
    await page.getByRole("button", { name: "Текст", exact: true }).click();
    await waitFor("ocr_png");
    await page.keyboard.press("Escape");
    await waitFor("capture_close");
    await reopen();
    await page.evaluate((outcome) => {
      if (outcome === "resolve") window.ocr.resolve({ text: "old" });
      else window.ocr.reject("old error");
    }, outcome);
    await page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))));
    assert.deepEqual(await calls(), ["capture_image", "capture_show"], "Cancelled OCR touched a new capture");
    assert.equal(await page.locator(".cap-status").count(), 0);
    await page.keyboard.press("Escape");
    await page.keyboard.press("Escape");
    assert.deepEqual(await calls(), ["capture_image", "capture_show", "capture_close"]);
    await reopen();
  }
  await select();
  await page.getByRole("button", { name: "Перевести" }).click();
  await waitFor("ocr_png");
  await page.evaluate(() => window.ocr.resolve({ text: "current" }));
  await waitFor("capture_text");
  assert.deepEqual(await calls(), ["capture_image", "capture_show", "ocr_png", "capture_text"]);
  console.log("Capture: cancelled and current OCR, failure isolation, repeated Escape, reopen OK");

  for (const label of ["Текст", "Перевести"]) {
    await reopen();
    await select();
    const action = page.getByRole("button", { name: label, exact: true });
    for (const fail of [true, false]) {
      await page.evaluate((fail) => { window.failTextCopy = fail; window.ocr = null; }, fail);
      await action.click();
      await page.waitForFunction(() => window.ocr);
      await page.evaluate(() => window.ocr.resolve({ text: "Результат" }));
      if (fail) {
        await page.getByRole("alert").waitFor();
        assert.ok((await page.getByRole("alert").textContent()).includes("«" + label + "»"));
        assert.equal(await page.locator(".cap-size").textContent(), "420x220");
        assert.ok(await action.isEnabled());
      }
    }
    assert.deepEqual(await calls(), ["capture_image", "capture_show", "ocr_png", "capture_text", "ocr_png", "capture_text"]);
  }
  console.log("OCR: refused clipboard keeps the region and offers the correct action for retry");

  await reopen();
  await select();
  await page.evaluate(() => { window.sent = []; });
  await page.getByRole("button", { name: "В проект…" }).click();
  const filter = page.getByRole("textbox", { name: "Найти проект" });
  const send = page.getByRole("button", { name: "Отправить" });
  await filter.waitFor();
  assert.equal(await page.locator(".papka-project.active").textContent(), "● Альфа");
  for (const query of ["Нет совпадений", "Бета"]) {
    await filter.fill(query);
    await filter.press("Enter");
    await page.getByRole("textbox", { name: "Подпись записи" }).press("Enter");
    await page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))));
    assert.deepEqual(await page.evaluate(() => window.sent), [], "Filter must not submit a hidden project");
    assert.equal(await send.isDisabled(), true);
    assert.equal(await page.locator(".papka-foot [title]").count(), 0);
    if (query === "Бета") assert.equal(await page.getByRole("status").textContent(), "Выберите проект из списка");
  }
  await filter.fill("");
  assert.equal(await page.locator(".papka-project.active").textContent(), "● Альфа");
  await filter.fill("Бета");
  await page.getByRole("button", { name: "Бета", exact: true }).click();
  assert.equal(await send.isEnabled(), true);
  await send.dblclick();
  await waitFor("papka_send_capture");
  assert.deepEqual(await page.evaluate(() => window.sent), ["b"]);
  assert.equal(await page.evaluate(() => window.presentedInbox), "B/_Входящие");
  console.log("Projects: hidden active target blocked, explicit visible choice delivered once");

  await reopen();
  await select();
  await page.evaluate(() => { window.sent = []; window.longList = true; window.offline = true; });
  await page.getByRole("button", { name: "В проект…" }).click();
  const picked = page.locator(".papka-project.active");
  await picked.waitFor();
  const visibleChoice = () => picked.evaluate((el) => {
    const list = el.parentElement.getBoundingClientRect();
    const item = el.getBoundingClientRect();
    return item.top >= list.top - 1 && item.bottom <= list.bottom + 1;
  });
  assert.ok(await visibleChoice(), "Active Papka destination is below the visible project list");
  await filter.fill("Проект 29");
  await filter.fill("");
  assert.ok(await visibleChoice(), "Clearing a filter hid the selected project");
  const caption = page.getByRole("textbox", { name: "Подпись записи" });
  await caption.fill("Проверка повтора");
  await send.click();
  const failed = page.locator(".papka-foot [role=alert]");
  await failed.waitFor();
  assert.equal(await failed.getAttribute("title"), await failed.textContent());
  assert.ok(await failed.evaluate((el) => el.clientHeight > 20 && el.scrollWidth <= el.clientWidth));
  assert.ok(await visibleChoice(), "Error displaced the chosen destination");
  assert.equal(await caption.inputValue(), "Проверка повтора");
  await page.evaluate(() => { window.offline = false; window.longList = false; });
  await send.click();
  await page.locator(".papka-send").waitFor({ state: "detached" });
  assert.deepEqual(await page.evaluate(() => window.sent), ["p29", "p29"]);
  assert.equal(await page.evaluate(() => window.presentedInbox), "29/_Входящие");
  console.log("Project picker: active item revealed; long failure readable; retry retains caption and destination");

  const dragRegion = async () => {
    await page.mouse.move(100, 100);
    await page.mouse.down();
    await page.mouse.move(300, 250, { steps: 3 });
  };
  const savedSizes = () => page.evaluate(() => window.saved);
  for (const key of ["Enter", "Control+c", "Control+s"]) {
    await reopen();
    await dragRegion();
    await page.keyboard.press(key);
    await page.mouse.up();
    await page.keyboard.press(key);
    await waitFor("capture_close");
    assert.deepEqual(await savedSizes(), [[200, 150]], key + " must not export the whole screen during a drag");
  }
  await reopen();
  await page.keyboard.press("Enter");
  await waitFor("capture_close");
  assert.deepEqual(await savedSizes(), [[1280, 720]], "Intentional full-screen Enter must still work");

  const interrupt = async (event) => {
    await page.evaluate((type) => {
      document.querySelector(".capture").dispatchEvent(new PointerEvent(type, { pointerId: window.pointer, bubbles: true }));
    }, event);
    await page.mouse.up();
  };
  await reopen();
  await dragRegion();
  await interrupt("pointercancel");
  assert.equal(await page.locator(".cap-size").count(), 0);
  assert.deepEqual(await savedSizes(), []);
  await select();
  await dragRegion(); // arrow draft
  await interrupt("lostpointercapture");
  assert.equal(await page.getByTitle("Отменить (Ctrl+Z)").isDisabled(), true);
  await page.keyboard.press("Escape");

  for (const event of ["pointercancel", "lostpointercapture"]) {
    await reopen();
    await select();
    await page.keyboard.press("v");
    await dragRegion();
    await interrupt(event);
    assert.equal(await page.locator(".cap-size").textContent(), "420x220", event + " must restore committed region");
    await page.keyboard.press("Enter");
    await waitFor("capture_close");
    assert.deepEqual(await savedSizes(), [[420, 220]]);
  }
  console.log("Region: no early export; complete, cancelled and interrupted drags; full-screen Enter OK");

  await reopen();
  await select();
  const slider = page.getByRole("slider");
  const oldWidth = await slider.inputValue();
  await slider.press("ArrowRight");
  assert.equal(Number(await slider.inputValue()), Number(oldWidth) + 1);
  assert.equal(await slider.evaluate((el) => getComputedStyle(el).outlineWidth), "2px");
  await slider.press("Escape");
  assert.deepEqual(await calls(), ["capture_image", "capture_show", "capture_close"], "Esc after width change");

  await reopen();
  await select();
  await page.getByTitle("Отмена (Esc)").press("Enter");
  assert.deepEqual(await calls(), ["capture_image", "capture_show", "capture_close"], "Focused Cancel must not save");
  await reopen();
  await select();
  const picker = page.getByRole("button", { name: "В проект…" });
  await picker.press("Enter");
  const beta = page.getByRole("button", { name: "Бета", exact: true });
  await beta.press("Enter");
  assert.equal(await beta.getAttribute("aria-pressed"), "true");
  await beta.press("v");
  assert.equal(await page.locator(".capture.tool-arrow").count(), 1);
  await page.getByRole("button", { name: "Закрыть", exact: true }).press("Enter");
  assert.equal(await page.locator(".papka-send").count(), 0);
  await picker.click();
  await filter.press("Escape");
  assert.equal(await page.locator(".papka-send").count(), 0);
  assert.equal((await calls()).includes("capture_close"), false);
  assert.equal((await calls()).includes("editor_result"), false);
  assert.equal((await calls()).includes("papka_send_capture"), false);
  await page.keyboard.press("t");
  await page.mouse.click(450, 175);
  const mark = page.locator(".ed-text");
  await mark.fill("Отменённая пометка");
  await mark.press("Escape");
  assert.equal(await mark.count(), 0);
  assert.equal((await calls()).includes("capture_close"), false);
  await page.keyboard.press("Escape");
  await waitFor("capture_close");
  assert.deepEqual(await savedSizes(), []);
  console.log("Keyboard: slider, focused Cancel, nested picker and text-field precedence OK");

  await reopen();
  await select();
  await page.keyboard.press("t");
  await page.mouse.click(465, 180);
  await mark.fill("Сохранить эту пометку");
  await mark.press("Enter");
  const original = await page.locator(".cap-canvas").evaluate((el) => el.toDataURL());
  await page.evaluate(() => { window.failSave = true; });
  await page.getByRole("button", { name: "Готово" }).click();
  await waitFor("editor_result");
  assert.equal((await calls()).includes("capture_close"), false, "Shelf failure closed the capture");
  await page.getByText(/Нет места на диске/).waitFor();
  assert.equal(await page.locator(".cap-fly").count(), 0);
  assert.equal(await page.locator(".cap-size").textContent(), "420x220");
  assert.equal(await page.locator(".cap-canvas").evaluate((el, reference) => el.toDataURL() === reference, original), true);
  assert.equal(await page.getByTitle("Отменить (Ctrl+Z)").isEnabled(), true);
  await page.evaluate(() => { window.failSave = false; });
  await page.getByRole("button", { name: "Готово" }).click();
  await waitFor("capture_close");
  assert.deepEqual(await calls(), ["capture_image", "capture_show", "editor_result", "editor_result", "capture_close"]);
  assert.deepEqual(await savedSizes(), [[420, 220], [420, 220]]);

  await reopen();
  await page.evaluate(() => { window.failCopy = true; window.retried = []; });
  await page.keyboard.press("Enter");
  const retry = page.getByRole("button", { name: "Повторить копирование" });
  await retry.waitFor();
  assert.match(await page.getByRole("alert").textContent(), /на полке/);
  await retry.click();
  await waitFor("shelf_copy");
  assert.equal((await calls()).includes("capture_close"), false);
  await page.evaluate(() => { window.failCopy = false; });
  await page.keyboard.press("Enter");
  await waitFor("capture_close");
  assert.deepEqual(await page.evaluate(() => window.retried), ["shot-123", "shot-123"]);
  assert.deepEqual(await savedSizes(), [[1280, 720]], "Clipboard retry must not insert another shelf item");
  console.log("Save: failed write preserves area and text; clipboard-only retry never resaves OK");

  await reopen();
  await page.evaluate(() => {
    window.animationMode(true);
    window.failClose = true;
    const animate = Element.prototype.animate;
    Element.prototype.animate = function (...args) {
      const animation = animate.apply(this, args);
      if (this.classList.contains("cap-fly")) {
        animation.pause();
        window.pausedFlight = true;
        Element.prototype.animate = animate;
      }
      return animation;
    };
  });
  await page.keyboard.press("Enter");
  await page.waitForFunction(() => window.pausedFlight, null, { timeout: 2000 });
  await page.waitForFunction(() => window.calls.includes("capture_close"), null, { timeout: 2500 });
  await page.getByRole("alert").filter({ hasText: "Снимок скопирован" }).waitFor({ timeout: 2000 });
  assert.equal(await page.locator(".cap-fly").count(), 0);
  await page.evaluate(() => { window.failClose = false; });
  await page.keyboard.press("Enter");
  await page.waitForFunction(() => window.calls.filter(c => c === "capture_close").length === 2);
  assert.deepEqual(await calls(), ["capture_image", "capture_show", "editor_result", "capture_close", "capture_close"]);
  console.log("Save: paused animation cannot block close and a failed close never repeats the write");

  const rectangle = (selector) => page.locator(selector).boundingBox();
  const inBounds = (box, viewport) =>
    box.x >= 0 && box.y >= 0 && box.x + box.width <= viewport.width && box.y + box.height <= viewport.height;
  const separate = (a, b) => a.x >= b.x + b.width || b.x >= a.x + a.width || a.y >= b.y + b.height || b.y >= a.y + a.height;
  const settled = () => page.evaluate(() => Promise.allSettled(document.getAnimations().map((animation) => animation.finished)));
  for (const viewport of [{ width: 1280, height: 720 }, { width: 640, height: 480 }, { width: 360, height: 640 }]) {
    // Verify each layout in a freshly opened window. Monitor changes in
    // an existing window are a separate lifecycle check.
    await page.setViewportSize(viewport);
    await page.reload();
    await waitFor("capture_show");
    await settled();
    assert.ok(inBounds(await rectangle(".cap-hint"), viewport), "The initial hint must fit");
    await page.mouse.move(viewport.width - 20, viewport.height - 21);
    await page.mouse.down();
    await page.mouse.move(viewport.width - 2, viewport.height - 3, { steps: 3 });
    await page.mouse.up();
    await settled();
    const bar = await rectangle(".cap-bar");
    const label = await rectangle(".cap-size");
    assert.ok(inBounds(label, viewport) && separate(label, bar), JSON.stringify({ viewport, label, bar }));
    assert.ok(inBounds(await rectangle('[title="Отмена (Esc)"]'), viewport));
    await picker.click();
    await filter.waitFor();
    await settled();
    const panel = await rectangle(".cap-papka");
    assert.ok(inBounds(panel, viewport) && separate(panel, bar), "Project panel must fit without covering toolbar");
    await filter.press("Escape");
    await page.evaluate(() => { window.failSave = true; });
    await page.getByRole("button", { name: "Готово" }).click();
    await page.getByText(/Нет места на диске/).waitFor();
    const alert = await rectangle(".cap-status");
    assert.ok(inBounds(alert, viewport) && separate(alert, bar), JSON.stringify({ viewport, alert, bar }));
    await page.evaluate(() => { window.failSave = false; });
    await page.keyboard.press("Escape");
  }
  console.log("Layout: size, toolbar, project panel and errors fit at right/bottom edge and on narrow screens");

  // A reused capture window changes bounds when the next monitor differs.
  // Include the transition after successful output as well as after Esc.
  for (let i = 0; i < 10; i++) {
    const viewport = i % 2 ? { width: 360, height: 640 } : { width: 1280, height: 720 };
    await page.evaluate((enabled) => window.animationMode(enabled), i < 5);
    await page.setViewportSize(viewport);
    await reopen();
    assert.equal(await page.evaluate(() => window.correctFrame), true, "Stale pixels at reveal");
    const canvas = page.locator(".cap-canvas");
    assert.deepEqual(await canvas.evaluate((el) => [el.width, el.height]), [viewport.width, viewport.height]);
    assert.equal(await page.locator(".cap-size, .cap-status, .cap-fly").count(), 0);
    await dragRegion();
    await page.mouse.up();
    if (i % 3 === 0) await page.keyboard.press("Enter");
    else await page.keyboard.press("Escape");
    await waitFor("capture_close");
  }
  console.log("Reuse: ten monitor-size changes after Escape and save with no stale or missing canvas");
  assert.deepEqual(errors, []);
}

(async () => {
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM });
  try {
    await check(browser);
  } finally {
    await browser.close();
  }
})().catch((error) => { console.error(error); process.exitCode = 1; });
