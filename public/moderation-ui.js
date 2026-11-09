"use strict";

// 全局与单群共用同一套词库编辑交互，保留原表单控件及保存逻辑。
var ModerationUi = (function () {
  function element(tag, className, text) {
    var node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
  }

  function button(text, action) {
    var node = element("button", "btn btn-quiet", text);
    node.type = "button";
    node.addEventListener("click", action);
    return node;
  }

  function mount(section, controls, options) {
    Object.keys(controls).forEach(function (key) {
      if (!controls[key].id) controls[key].id = "room-moderation-" + options.index + "-" + key;
    });
    var words = controls.words, warning = controls.warning;
    var fields = section.querySelector(".moderation-fields");
    var heading = section.querySelector(".section-heading");
    heading.classList.add("moderation-heading");
    heading.appendChild(element("span", "moderation-scope", options.room ? "本群设置" : "全局默认"));
    var master = controls.enabled.closest(".setting-row");
    master.classList.add("moderation-master");
    master.querySelector("small").textContent = "命中词库后撤回整条消息并提醒发送者；机器人须具有群管理员权限。";

    var editor = words.closest(".form-group");
    editor.classList.add("blocked-word-editor");
    var wordLabel = editor.querySelector("label");
    wordLabel.textContent = "屏蔽词库";
    var wordHeading = element("div", "moderation-block-heading");
    var counter = element("span", "blocked-word-count", "0 / 500");
    counter.setAttribute("aria-label", "有效屏蔽词数量，上限 500 个");
    wordHeading.append(wordLabel, counter);
    editor.replaceChildren(wordHeading);
    editor.appendChild(element("p", "moderation-caption", "每行一个词，支持整段粘贴；每个词最多 80 字。"));
    var toolbar = element("div", "blocked-word-toolbar");
    var status = element("p", "blocked-word-status");
    status.id = words.id + "-status";
    status.setAttribute("role", "status");
    words.setAttribute("aria-describedby", status.id);
    words.spellcheck = false;
    words.rows = 12;
    words.placeholder = "在这里输入或粘贴词库，每行一个词\n\n也可以通过上方按钮导入 TXT 文件";

    var tidy = button("整理去重", function () {
      try {
        words.value = options.parse(words.value).join("\n");
        words.dispatchEvent(new Event("input", { bubbles: true }));
        options.notify("词库已整理，请保存设置", "success");
      } catch (error) { options.notify(error.message, "error"); }
    });
    var picker = element("input");
    picker.type = "file"; picker.accept = ".txt,text/plain"; picker.hidden = true;
    picker.setAttribute("aria-label", "选择屏蔽词 TXT 文件");
    var importButton = button("导入 TXT", function () { picker.click(); });
    importButton.title = "将文件中的词语合并到当前词库，支持 UTF-8 / GB18030";
    picker.addEventListener("change", async function () {
      var file = picker.files[0];
      if (!file) return;
      importButton.disabled = true;
      try {
        if (!/\.txt$/i.test(file.name)) throw new Error("请选择 TXT 文本文件");
        if (file.size > 1024 * 1024) throw new Error("词库文件不能超过 1 MB");
        var bytes = await file.arrayBuffer(), text;
        try { text = new TextDecoder("utf-8", { fatal: true }).decode(bytes); }
        catch (decodeError) { text = new TextDecoder("gb18030", { fatal: true }).decode(bytes); }
        if (text.includes("\u0000")) throw new Error("文件不是有效的文本词库");
        var original = options.parse(words.value);
        var merged = options.parse(words.value + "\n" + text);
        words.value = merged.join("\n");
        words.dispatchEvent(new Event("input", { bubbles: true }));
        options.notify("已合并 " + (merged.length - original.length) + " 个新词，请保存设置", "success");
      } catch (error) { options.notify("导入失败：" + error.message, "error"); }
      finally { importButton.disabled = false; picker.value = ""; }
    });
    var exportButton = button("导出 TXT", function () {
      try {
        var text = options.parse(words.value).join("\n");
        var url = URL.createObjectURL(new Blob(["\uFEFF" + text + "\n"], { type: "text/plain;charset=utf-8" }));
        var link = element("a");
        link.href = url; link.download = options.room ? "群屏蔽词库.txt" : "全局屏蔽词库.txt";
        document.body.appendChild(link); link.click(); link.remove();
        setTimeout(function () { URL.revokeObjectURL(url); }, 1000);
      } catch (error) { options.notify(error.message, "error"); }
    });
    toolbar.append(tidy, importButton, exportButton, picker);
    editor.append(toolbar, words, status);
    editor.appendChild(element("p", "field-hint blocked-word-rules", "按包含关系匹配，忽略大小写、全半角、空白及零宽字符。导入会合并现有词库，保存后生效。"));

    var side = element("div", "moderation-options");
    var imageCard = element("div", "moderation-option-card");
    imageCard.appendChild(element("h3", "moderation-card-title", "图片检测"));
    var imageCaption = element("p", "moderation-caption");
    imageCard.appendChild(imageCaption);
    var ocrRow = controls.ocr.closest(".setting-row");
    ocrRow.querySelector("strong").textContent = "识别图片文字";
    ocrRow.querySelector("small").textContent = "在服务器上进行本地 OCR";
    var aiRow = controls.ai.closest(".setting-row");
    aiRow.querySelector("strong").textContent = "AI 识图兜底";
    aiRow.querySelector("small").textContent = "使用本群配置的模型；须支持图片输入";
    imageCard.append(ocrRow, aiRow);
    var confidenceGroup = controls.confidence.closest(".form-group");
    confidenceGroup.classList.add("moderation-number-field");
    confidenceGroup.querySelector("label").textContent = "OCR 置信度阈值";
    var confidenceHint = confidenceGroup.querySelector(".field-hint");
    if (confidenceHint) confidenceHint.remove();
    imageCard.appendChild(confidenceGroup);
    imageCard.appendChild(element("p", "field-hint", "默认 0.8；含低置信度文字、空结果或识别失败时，可使用 AI 兜底。"));

    var warningCard = element("div", "moderation-option-card");
    warningCard.appendChild(element("h3", "moderation-card-title", "命中后的提醒"));
    var warningGroup = warning.closest(".form-group");
    var oldHint = warningGroup.querySelector(".field-hint");
    if (oldHint) oldHint.remove();
    warning.rows = 4;
    warningCard.appendChild(warningGroup);
    var variables = element("div", "template-vars moderation-warning-vars");
    variables.setAttribute("aria-label", "警告文案可用变量");
    [["source", "消息类型"], ["result", "撤回结果"], ["userId", "发送者 QQ"], ["groupId", "群号"]].forEach(function (item) {
      var chip = button(item[1], function () {
        var token = "{{" + item[0] + "}}", start = warning.selectionStart, end = warning.selectionEnd;
        if (warning.value.length - (end - start) + token.length > warning.maxLength) {
          options.notify("警告文案最多 2000 字", "error"); return;
        }
        warning.setRangeText(token, start, end, "end"); warning.focus();
        warning.dispatchEvent(new Event("input", { bubbles: true }));
      });
      chip.className = "var-chip"; chip.title = "插入 {{" + item[0] + "}}";
      variables.appendChild(chip);
    });
    warningCard.appendChild(variables);
    var preview = element("div", "moderation-warning-preview");
    preview.appendChild(element("span", "moderation-caption", "警告预览 · 示例"));
    var previewText = element("p");
    preview.appendChild(previewText);
    warningCard.appendChild(preview);
    var cooldownGroup = controls.cooldown.closest(".form-group");
    cooldownGroup.classList.add("moderation-number-field");
    cooldownGroup.querySelector("label").textContent = "同一成员警告冷却（秒）";
    var cooldownHint = cooldownGroup.querySelector(".field-hint");
    if (cooldownHint) cooldownHint.remove();
    warningCard.appendChild(cooldownGroup);
    warningCard.appendChild(element("p", "field-hint", "冷却只减少重复警告，每条命中消息仍会撤回；0 表示每条都警告。撤回失败会明确提示。"));
    side.append(imageCard, warningCard);
    fields.replaceChildren(editor, side);

    var footer = section.querySelector(".today-meal-settings-actions") || element("div");
    footer.className = "moderation-footer";
    var saveButton = footer.querySelector("button");
    if (!saveButton) saveButton = button("保存对象设置", options.onSave);
    saveButton.className = "btn btn-primary";
    var footerCopy = element("div");
    var saveState = element("span", "moderation-save-state", "修改后点击保存生效");
    footerCopy.appendChild(saveState);
    footerCopy.appendChild(element("p", "field-hint", options.room ? "保存此页面的全部个性化设置；空词库将覆盖全局词库。" : "作为全局默认值；监听对象可在“设置”中单独覆盖。"));
    footer.replaceChildren(footerCopy, saveButton);
    var directHint = section.querySelector(":scope > .field-hint");
    if (directHint) directHint.remove();
    section.appendChild(footer);

    var saved;
    function snapshot() {
      return JSON.stringify(Object.keys(controls).map(function (key) {
        var control = controls[key]; return control.type === "checkbox" ? control.checked : control.value;
      }));
    }
    function update() {
      var parsed, error = "";
      try { parsed = options.parse(words.value); }
      catch (e) { error = e.message; }
      counter.textContent = parsed ? parsed.length + " / 500" : "请检查词库";
      editor.classList.toggle("has-error", !!error);
      words.setAttribute("aria-invalid", error ? "true" : "false");
      var nonempty = words.value.split(/\r?\n/).filter(function (line) { return line.trim(); }).length;
      var duplicates = parsed ? nonempty - parsed.length : 0;
      status.textContent = error || (!parsed.length ? "词库为空，不会执行拦截。" : duplicates > 0 ? "有 " + duplicates + " 行重复或无效内容，保存时会自动合并。" : "共 " + parsed.length + " 个有效词，保存时自动去重。" );
      tidy.disabled = !!error || !nonempty;
      exportButton.disabled = !!error || !parsed.length;
      controls.ai.disabled = controls.confidence.disabled = !controls.ocr.checked;
      imageCaption.textContent = !controls.ocr.checked ? "图片检测已关闭，启用后生效。" : controls.ai.checked ? "先本地识别，不可靠时再交给 AI。" : "仅使用本地 OCR，识别失败时跳过图片。";
      aiRow.classList.toggle("is-inactive", !controls.ocr.checked);
      confidenceGroup.classList.toggle("is-inactive", !controls.ocr.checked);
      var template = warning.value.trim();
      var rendered = template.replace(/\{\{(source|result|userId|groupId)\}\}/g, function (_, key) {
        return { source: "图片内容", result: "已撤回", userId: "123456", groupId: "示例群" }[key];
      });
      previewText.textContent = template ? "@发送者 " + rendered : "填写警告文案后显示预览。";
      var dirty = saved !== snapshot();
      saveState.textContent = dirty ? "有未保存的修改" : "修改后点击保存生效";
      saveState.classList.toggle("is-dirty", dirty);
    }
    Object.keys(controls).forEach(function (key) {
      controls[key].addEventListener("input", update);
      controls[key].addEventListener("change", update);
      var control = controls[key];
      var group = control.closest(".form-group");
      if (group) group.querySelector("label").htmlFor = control.id;
    });
    function reset() { saved = snapshot(); update(); }
    reset();
    return { reset: reset };
  }
  return { mount: mount };
}());
