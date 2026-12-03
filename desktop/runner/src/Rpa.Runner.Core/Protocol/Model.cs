using System.Text.Json;
using System.Text.RegularExpressions;

namespace Rpa.Runner.Core.Protocol;

/// <summary>Selects top-level windows; every given field must match. <c>Exe</c> is a file name, case-insensitive.</summary>
public sealed record WindowSel(string? Exe, string? Title, string? TitlePattern, string? AutomationId, string? ClassName)
{
    public override string ToString() => Describe.Fields(("exe", Exe), ("title", Title), ("titlePattern", TitlePattern),
        ("automationId", AutomationId), ("className", ClassName));
}

/// <summary>UI Automation properties to match; <c>Index</c> picks among siblings that match the rest (0-based).
/// <c>Row</c> stands alone in its condition: see <see cref="RowCond"/>.</summary>
public sealed record Cond(string? ControlType, string? AutomationId, string? Name, string? ClassName, int? Index, RowCond? Row = null)
{
    /// <summary>Matches every element (a search for all descendants).</summary>
    public static readonly Cond Any = new(null, null, null, null, null);

    public override string ToString() => Row is not null ? Row.ToString() : Describe.Fields(("controlType", ControlType), ("automationId", AutomationId),
        ("name", Name), ("className", ClassName), ("index", Index?.ToString(System.Globalization.CultureInfo.InvariantCulture)));
}

/// <summary>A column of a grid: by its header text (exact), or by its index from 0.</summary>
public sealed record ColumnRef(string? Header, int? Index)
{
    /// <summary>As messages name it: <c>"Invoice"</c>, or <c>2 (counted from 0)</c>.</summary>
    public override string ToString() => Header is not null
        ? Describe.Quote(Header)
        : $"{Index!.Value.ToString(System.Globalization.CultureInfo.InvariantCulture)} (counted from 0)";
}

/// <summary>
/// The one row, of the grid the conditions before it found, whose cell in <c>Column</c> holds exactly <c>Value</c>
/// (ordinal, the cell's text as a table read returns it); <c>Cell</c> names that row's cell in another column to act on.
/// The value comes from the bot's input: <see cref="ToString"/>, every message and every log line leave it out.
/// </summary>
public sealed record RowCond(ColumnRef Column, string Value, ColumnRef? Cell)
{
    public override string ToString() => Cell is null ? $"{{row: column={Column}}}" : $"{{row: column={Column}, cell={Cell}}}";
}

/// <summary>A path of conditions matched as descendants in order, with optional fallbacks. A path may hold one row
/// condition (<see cref="RowAt"/>), after the grid's conditions and only in act; it then has no fallbacks.</summary>
public sealed record Target(WindowSel? Window, IReadOnlyList<Cond> Path, IReadOnlyList<Target> Fallbacks)
{
    /// <summary>Where the path's row condition is, or null.</summary>
    public int? RowAt => Path.Select((c, i) => (c, i)).Where(x => x.c.Row is not null).Select(x => (int?)x.i).FirstOrDefault();

    /// <summary>A description for error messages: the window selector and the path, never a typed value.</summary>
    public string Describe()
    {
        var path = string.Join(" > ", Path.Select(c => c.ToString()));
        return Window is null ? path : $"{Window} :: {path}";
    }
}

public enum ActionKind { Click, DoubleClick, Type, Select, Check, Uncheck, Key, Read, Expand, Focus }

/// <summary>How an act is checked. <c>Repair</c>: exploration only (expand, read, Escape while a menu is open, click on
/// tabs, list items and tree items). <c>Probe</c>: a step the repair added or retargeted, on a control nobody approved
/// yet (see RunnerService.CheckProbe).</summary>
public enum ActMode { Step, Repair, Probe }

/// <summary>A piece of a <c>type</c> value: literal text, or the run's export directory.</summary>
public sealed record Segment(string? Text, bool ExportDir);

public sealed record AppSpec(string Exe, IReadOnlyList<string> Args);

internal static class Describe
{
    public static string Fields(params (string Key, string? Value)[] fields)
    {
        var parts = fields.Where(f => f.Value is not null).Select(f => $"{f.Key}={Quote(f.Value!)}");
        return "{" + string.Join(", ", parts) + "}";
    }

    public static string Quote(string s) => "\"" + (s.Length > 80 ? s[..80] + "..." : s) + "\"";
}

/// <summary>Reads and validates request params. Every failure is -32602 with the offending field named.</summary>
public sealed class Params
{
    private readonly JsonElement _root;

    public Params(JsonElement? root)
    {
        if (root is { ValueKind: JsonValueKind.Object } r) _root = r;
        else if (root is null || root.Value.ValueKind is JsonValueKind.Undefined or JsonValueKind.Null)
            _root = JsonDocument.Parse("{}").RootElement;
        else throw RpcErrors.InvalidParamsError("params must be an object");
    }

    public JsonElement Root => _root;

    public bool Has(string name) => _root.TryGetProperty(name, out var v) && v.ValueKind != JsonValueKind.Null;

    public string? OptString(string name) => ReadString(_root, name, required: false);

    public string ReqString(string name) => ReadString(_root, name, required: true)!;

    public bool? OptBool(string name)
    {
        if (!_root.TryGetProperty(name, out var v) || v.ValueKind == JsonValueKind.Null) return null;
        return v.ValueKind switch
        {
            JsonValueKind.True => true,
            JsonValueKind.False => false,
            _ => throw RpcErrors.InvalidParamsError($"{name} must be a boolean"),
        };
    }

    public long? OptLong(string name, long min, long max)
    {
        if (!_root.TryGetProperty(name, out var v) || v.ValueKind == JsonValueKind.Null) return null;
        if (v.ValueKind != JsonValueKind.Number || !v.TryGetInt64(out var n))
            throw RpcErrors.InvalidParamsError($"{name} must be an integer");
        if (n < min || n > max) throw RpcErrors.InvalidParamsError($"{name} must be between {min} and {max}");
        return n;
    }

    public long ReqLong(string name, long min, long max) =>
        OptLong(name, min, max) ?? throw RpcErrors.InvalidParamsError($"{name} is required");

    /// <summary>The target <paramref name="name"/>. A row condition only where <paramref name="allowRow"/> (act).</summary>
    public Target ReqTarget(string name, bool allowRow = false)
    {
        if (!_root.TryGetProperty(name, out var v) || v.ValueKind == JsonValueKind.Null)
            throw RpcErrors.InvalidParamsError($"{name} is required");
        var target = ParseTarget(v, name, depth: 0);
        if (!allowRow && target.RowAt is int at) throw RpcErrors.InvalidParamsError($"{name}.path[{at}]: a row condition is only allowed in act");
        return target;
    }

    public Target? OptTarget(string name) => Has(name) ? ReqTarget(name) : null;

    public WindowSel? OptWindow(string name) =>
        _root.TryGetProperty(name, out var v) && v.ValueKind != JsonValueKind.Null ? ParseWindow(v, name) : null;

    public ActionKind ReqAction(string name)
    {
        var s = ReqString(name);
        return s switch
        {
            "click" => ActionKind.Click,
            "doubleClick" => ActionKind.DoubleClick,
            "type" => ActionKind.Type,
            "select" => ActionKind.Select,
            "check" => ActionKind.Check,
            "uncheck" => ActionKind.Uncheck,
            "key" => ActionKind.Key,
            "read" => ActionKind.Read,
            "expand" => ActionKind.Expand,
            "focus" => ActionKind.Focus,
            _ => throw RpcErrors.InvalidParamsError($"{name} is not a known action"),
        };
    }

    public ActMode OptMode(string name) => OptString(name) switch
    {
        null or "step" => ActMode.Step,
        "repair" => ActMode.Repair,
        "probe" => ActMode.Probe,
        _ => throw RpcErrors.InvalidParamsError($"{name} must be 'step', 'repair' or 'probe'"),
    };

    public IReadOnlyList<Segment>? OptSegments(string name)
    {
        if (!_root.TryGetProperty(name, out var v) || v.ValueKind == JsonValueKind.Null) return null;
        if (v.ValueKind != JsonValueKind.Array) throw RpcErrors.InvalidParamsError($"{name} must be an array");
        var list = new List<Segment>();
        var i = 0;
        foreach (var s in v.EnumerateArray())
        {
            var where = $"{name}[{i++}]";
            if (s.ValueKind != JsonValueKind.Object) throw RpcErrors.InvalidParamsError($"{where} must be an object");
            var props = s.EnumerateObject().Select(p => p.Name).ToList();
            if (props.Count != 1) throw RpcErrors.InvalidParamsError($"{where} must have exactly one of text or exportDir");
            if (s.TryGetProperty("text", out var t))
            {
                if (t.ValueKind != JsonValueKind.String) throw RpcErrors.InvalidParamsError($"{where}.text must be a string");
                list.Add(new Segment(t.GetString(), false));
            }
            else if (s.TryGetProperty("exportDir", out var e))
            {
                if (e.ValueKind != JsonValueKind.True) throw RpcErrors.InvalidParamsError($"{where}.exportDir must be true");
                list.Add(new Segment(null, true));
            }
            else throw RpcErrors.InvalidParamsError($"{where} must have exactly one of text or exportDir");
        }
        return list;
    }

    public AppSpec ReqApp(string name)
    {
        if (!_root.TryGetProperty(name, out var v) || v.ValueKind != JsonValueKind.Object)
            throw RpcErrors.InvalidParamsError($"{name} must be an object");
        var exe = ReadString(v, "exe", required: true, prefix: name + ".")!;
        if (exe.Length == 0) throw RpcErrors.InvalidParamsError($"{name}.exe must not be empty");
        var args = new List<string>();
        if (v.TryGetProperty("args", out var a) && a.ValueKind != JsonValueKind.Null)
        {
            if (a.ValueKind != JsonValueKind.Array) throw RpcErrors.InvalidParamsError($"{name}.args must be an array of strings");
            foreach (var x in a.EnumerateArray())
            {
                if (x.ValueKind != JsonValueKind.String) throw RpcErrors.InvalidParamsError($"{name}.args must be an array of strings");
                args.Add(x.GetString()!);
            }
        }
        return new AppSpec(exe, args);
    }

    private static string? ReadString(JsonElement obj, string name, bool required, string prefix = "")
    {
        if (!obj.TryGetProperty(name, out var v) || v.ValueKind == JsonValueKind.Null)
        {
            if (required) throw RpcErrors.InvalidParamsError($"{prefix}{name} is required");
            return null;
        }
        if (v.ValueKind != JsonValueKind.String) throw RpcErrors.InvalidParamsError($"{prefix}{name} must be a string");
        return v.GetString();
    }

    private const int MaxFallbacks = 10;
    private const int MaxPath = 20;

    internal static Target ParseTarget(JsonElement v, string where, int depth)
    {
        if (v.ValueKind != JsonValueKind.Object) throw RpcErrors.InvalidParamsError($"{where} must be an object");
        WindowSel? window = null;
        if (v.TryGetProperty("window", out var w) && w.ValueKind != JsonValueKind.Null) window = ParseWindow(w, where + ".window");
        if (!v.TryGetProperty("path", out var p) || p.ValueKind != JsonValueKind.Array)
            throw RpcErrors.InvalidParamsError($"{where}.path must be an array");
        var path = new List<Cond>();
        var i = 0;
        foreach (var c in p.EnumerateArray()) path.Add(ParseCond(c, $"{where}.path[{i++}]"));
        if (path.Count == 0) throw RpcErrors.InvalidParamsError($"{where}.path must not be empty");
        if (path.Count > MaxPath) throw RpcErrors.InvalidParamsError($"{where}.path has more than {MaxPath} entries");
        var rows = path.Select((c, k) => (c, k)).Where(x => x.c.Row is not null).Select(x => x.k).ToList();
        if (rows.Count > 1) throw RpcErrors.InvalidParamsError($"{where}.path has more than one row condition");
        if (rows.Count == 1 && rows[0] == 0) throw RpcErrors.InvalidParamsError($"{where}.path[0]: a row condition must follow the condition that finds the grid");
        if (rows.Count == 1 && depth > 0) throw RpcErrors.InvalidParamsError($"{where}.path[{rows[0]}]: a fallback has no row condition");
        var fallbacks = new List<Target>();
        if (v.TryGetProperty("fallbacks", out var f) && f.ValueKind != JsonValueKind.Null)
        {
            if (depth > 0) throw RpcErrors.InvalidParamsError($"{where}.fallbacks: fallbacks cannot be nested");
            if (f.ValueKind != JsonValueKind.Array) throw RpcErrors.InvalidParamsError($"{where}.fallbacks must be an array");
            var j = 0;
            foreach (var t in f.EnumerateArray()) fallbacks.Add(ParseTarget(t, $"{where}.fallbacks[{j++}]", depth + 1));
            if (fallbacks.Count > MaxFallbacks) throw RpcErrors.InvalidParamsError($"{where}.fallbacks has more than {MaxFallbacks} entries");
        }
        if (rows.Count == 1 && fallbacks.Count > 0) throw RpcErrors.InvalidParamsError($"{where}.fallbacks: a target with a row condition has no fallbacks");
        return new Target(window, path, fallbacks);
    }

    internal static WindowSel ParseWindow(JsonElement v, string where)
    {
        if (v.ValueKind != JsonValueKind.Object) throw RpcErrors.InvalidParamsError($"{where} must be an object");
        var sel = new WindowSel(
            ReadString(v, "exe", false, where + "."),
            ReadString(v, "title", false, where + "."),
            ReadString(v, "titlePattern", false, where + "."),
            ReadString(v, "automationId", false, where + "."),
            ReadString(v, "className", false, where + "."));
        if (sel.TitlePattern is not null)
        {
            try { _ = new Regex(sel.TitlePattern, RegexOptions.None, TimeSpan.FromMilliseconds(100)); }
            catch (ArgumentException) { throw RpcErrors.InvalidParamsError($"{where}.titlePattern is not a valid regular expression"); }
        }
        return sel;
    }

    private static readonly string[] CondKeys = ["controlType", "automationId", "name", "className", "index", "row"];
    private static readonly string[] RowKeys = ["column", "equals", "cell"];

    /// <summary>A condition. A key it does not know is refused, never ignored (a later condition must not be read as a
    /// looser one). <c>row</c> stands alone.</summary>
    internal static Cond ParseCond(JsonElement v, string where)
    {
        if (v.ValueKind != JsonValueKind.Object) throw RpcErrors.InvalidParamsError($"{where} must be an object");
        foreach (var prop in v.EnumerateObject())
            if (!CondKeys.Contains(prop.Name, StringComparer.Ordinal))
                throw RpcErrors.InvalidParamsError($"{where} has the unknown key {Describe.Quote(prop.Name)}");
        if (v.TryGetProperty("row", out var row) && row.ValueKind != JsonValueKind.Null)
        {
            if (v.EnumerateObject().Count() != 1) throw RpcErrors.InvalidParamsError($"{where} holds row alone: a row condition takes no other key");
            return new Cond(null, null, null, null, null, ParseRow(row, where + ".row"));
        }
        int? index = null;
        if (v.TryGetProperty("index", out var ix) && ix.ValueKind != JsonValueKind.Null)
        {
            if (ix.ValueKind != JsonValueKind.Number || !ix.TryGetInt32(out var n) || n < 0)
                throw RpcErrors.InvalidParamsError($"{where}.index must be a non-negative integer");
            index = n;
        }
        var cond = new Cond(
            ReadString(v, "controlType", false, where + "."),
            ReadString(v, "automationId", false, where + "."),
            ReadString(v, "name", false, where + "."),
            ReadString(v, "className", false, where + "."),
            index);
        if (cond.ControlType is null && cond.AutomationId is null && cond.Name is null && cond.ClassName is null)
            throw RpcErrors.InvalidParamsError($"{where} needs at least one of controlType, automationId, name, className");
        return cond;
    }

    private static RowCond ParseRow(JsonElement v, string where)
    {
        if (v.ValueKind != JsonValueKind.Object) throw RpcErrors.InvalidParamsError($"{where} must be an object");
        foreach (var prop in v.EnumerateObject())
            if (!RowKeys.Contains(prop.Name, StringComparer.Ordinal))
                throw RpcErrors.InvalidParamsError($"{where} has the unknown key {Describe.Quote(prop.Name)}");
        var column = ParseColumn(v, "column", where) ?? throw RpcErrors.InvalidParamsError($"{where}.column is required");
        var value = ReadString(v, "equals", required: true, prefix: where + ".")!;
        // An empty value would match the empty text a hidden cell is read as.
        if (value.Length == 0) throw RpcErrors.InvalidParamsError($"{where}.equals must not be empty");
        return new RowCond(column, value, ParseColumn(v, "cell", where));
    }

    private static ColumnRef? ParseColumn(JsonElement obj, string name, string where)
    {
        if (!obj.TryGetProperty(name, out var v) || v.ValueKind == JsonValueKind.Null) return null;
        if (v.ValueKind == JsonValueKind.String)
        {
            var header = v.GetString()!;
            if (header.Length == 0) throw RpcErrors.InvalidParamsError($"{where}.{name} must not be empty");
            return new ColumnRef(header, null);
        }
        if (v.ValueKind == JsonValueKind.Number && v.TryGetInt32(out var n) && n >= 0 && n < Ui.GridReader.MaxColumns) return new ColumnRef(null, n);
        throw RpcErrors.InvalidParamsError($"{where}.{name} must be a header text or a column index from 0 to {Ui.GridReader.MaxColumns - 1}");
    }
}
