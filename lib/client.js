/**
 * dsh-task-sweep — the browser half.
 *
 * One settings page for the plugin's single row: three switches, one per fold
 * channel. The Host owns the config form and hands it over as `props.form`
 * ({state: {status, value, revision, writable}, mutate(ops, revision)}). Every
 * switch is a Host live field, so a flip applies without reloading the plugin.
 *
 * Loaded through the Host module loader, like every shipped client plugin: a
 * plain module cannot be resolved, so the factory shape below is required.
 */
window.__ModuleLoader__.load({
  id: "dsh-task-sweep",
  factory: function (require) {
    var React = require("react");
    var module = { exports: {} };
    var exports = module.exports;

    var PACKAGE_ID = "dsh-task-sweep";
    var ROW_ID = "dsh-task-sweep";
    var SLOT_NAME = "plugins.row.config";

    var FIELDS = [
      { key: "foldReasoning", title: "折思考", desc: "把已完成项的思考过程替换成一行摘要。", default: true },
      { key: "foldToolOutput", title: "折工具输出", desc: "把已完成项的工具结果（截图最占体积）替换成一行摘要。", default: true },
      { key: "foldToolArgs", title: "折工具输入", desc: "把已完成项里 run_code 的程序正文替换成 [_swept] 占位。", default: true },
      { key: "foldOnTaskAction", title: "按任务完成自动折（Deep PTC）", desc: "任务 progress/complete 成功时，用已写好的证据或摘要自动折此前的结果。默认关。", default: false },
    ];

    var CSS = [
      ".tsw-page{display:flex;flex-direction:column;gap:2px;min-width:0;color:var(--dsw-alias-label-primary);font:inherit}",
      ".tsw-field{display:flex;align-items:flex-start;gap:16px;padding:12px 0;min-width:0}",
      ".tsw-field+.tsw-field{border-top:.5px solid var(--dsw-alias-border-l2)}",
      ".tsw-text{flex:1 1 auto;min-width:0;display:flex;flex-direction:column;gap:2px}",
      ".tsw-title{font-size:13px;font-weight:600;line-height:20px}",
      ".tsw-desc{font-size:12px;line-height:18px;color:var(--dsw-alias-label-tertiary)}",
      ".tsw-switch{flex:none;position:relative;width:40px;height:24px;padding:0;border:0;border-radius:999px;background:var(--dsw-alias-interactive-bg-hover);cursor:pointer;margin-top:1px}",
      ".tsw-switch[aria-checked=true]{background:var(--dsw-alias-state-business-primary)}",
      ".tsw-switch:disabled{opacity:.5;cursor:default}",
      ".tsw-switch::after{content:'';position:absolute;top:3px;left:3px;width:18px;height:18px;border-radius:50%;background:#fff;transition:transform .15s ease}",
      ".tsw-switch[aria-checked=true]::after{transform:translateX(16px)}",
      ".tsw-note{font-size:12px;line-height:18px;color:var(--dsw-alias-label-tertiary)}",
      ".tsw-error{font-size:12px;line-height:18px;color:var(--dsw-alias-state-error-primary)}",
    ].join("\n");

    function useFormState(form) {
      var fallback = (form && form.state) || { status: "unavailable" };
      var subscribe = form && typeof form.subscribe === "function" ? form : null;
      if (subscribe === null) return fallback;
      return React.useSyncExternalStore(
        function (listener) { return form.subscribe(listener); },
        function () { return form.getSnapshot(); },
      );
    }

    function Field(props) {
      return React.createElement("div", { className: "tsw-field" },
        React.createElement("div", { className: "tsw-text" },
          React.createElement("span", { className: "tsw-title" }, props.field.title),
          React.createElement("span", { className: "tsw-desc" }, props.field.desc),
        ),
        React.createElement("button", {
          type: "button",
          role: "switch",
          className: "tsw-switch",
          "aria-checked": props.checked ? "true" : "false",
          "aria-label": props.field.title,
          disabled: props.disabled,
          onClick: props.onToggle,
        }),
      );
    }

    function SettingsPage(props) {
      var form = props.form;
      var state = useFormState(form);
      var busyState = React.useState(false);
      var busy = busyState[0], setBusy = busyState[1];
      var msgState = React.useState("");
      var message = msgState[0], setMessage = msgState[1];

      if (state.status !== "ready" || state.writable === false) {
        return React.createElement("p", { className: "tsw-note", role: "status" },
          state.status === "loading" ? "正在读取配置…" : "当前配置不可写。");
      }
      var value = state.value || {};

      function flip(key, next) {
        if (busy) return;
        setBusy(true);
        setMessage("");
        Promise.resolve()
          .then(function () {
            return form.mutate([{ op: "set", path: [key], value: next }], state.revision);
          })
          .then(function (accepted) {
            if (!accepted) setMessage("宿主拒绝了这次修改。");
          })
          .catch(function (error) {
            setMessage(String((error && error.message) || error));
          })
          .then(function () { setBusy(false); });
      }

      var rows = FIELDS.map(function (field) {
        var checked = value[field.key] === undefined ? field.default : value[field.key] === true;
        return React.createElement(Field, {
          key: field.key,
          field: field,
          checked: checked,
          disabled: busy,
          onToggle: function () { flip(field.key, !checked); },
        });
      });

      return React.createElement("div", { className: "tsw-page" },
        React.createElement("style", null, CSS),
        rows,
        message === "" ? null : React.createElement("p", { className: "tsw-error", role: "alert" }, message),
      );
    }

    function apply(ctx) {
      try {
        // slots.inject takes a GENERATOR: the registration is yielded so the Host can
        // dispose it when the plugin unloads (dsh-ops and the shipped clients do the same).
        ctx.slots.inject(SLOT_NAME, function* () {
          yield ctx.slots.register(
            {
              name: SLOT_NAME,
              key: PACKAGE_ID + "#" + ROW_ID,
            },
            function RowConfig(props) {
              if (props.view !== "page") return null;
              return React.createElement(SettingsPage, props);
            },
          );
        });
      } catch (error) {
        try {
          console.error("[dsh-task-sweep] settings page registration failed:", error);
        } catch (ignored) {
          /* the plugin still sweeps; only the page is missing */
        }
      }
    }

    exports.name = "dsh-task-sweep-client";
    exports.inject = ["slots"];
    exports.apply = apply;
    return module.exports;
  },
});
