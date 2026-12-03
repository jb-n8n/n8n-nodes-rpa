namespace WpfDemo;

/// <summary>One row of the grid. <see cref="ToString"/> is what UI Automation shows as the row's name.</summary>
public sealed record Customer(int Id, string Name, string Company, string Status, string Email, decimal Balance)
{
    public static readonly string[] Companies = ["Granite Tools", "Harbor Foods", "Summit Energy", "Acme Paper Co", "Blue River Logistics"];
    public static readonly string[] Statuses = ["Active", "Paused", "Closed"];

    /// <summary>500 customers, the same every time: id 1 to 500.</summary>
    public static List<Customer> All() =>
        Enumerable.Range(1, 500).Select(i => new Customer(
            i, $"Customer {i:0000}", Companies[i % Companies.Length], Statuses[i % Statuses.Length],
            $"customer{i:0000}@example.test", Math.Round(i * 12.34m, 2))).ToList();

    /// <summary>A made-up PIN, shown only with --pin-column.</summary>
    public string Pin => (Id * 7919 % 10000).ToString("0000", System.Globalization.CultureInfo.InvariantCulture);

    public override string ToString() => Name;
}
