using System.IO;
using System.Text.Json;
using System.Windows;
using System.Windows.Controls;

namespace WpfDemo;

public partial class MainWindow : Window
{
    private readonly List<Customer> _all = Customer.All();
    private Customer? _current;

    public MainWindow()
    {
        InitializeComponent();
        if (Program.PinColumn)
            gridCustomers.Columns.Add(new DataGridTextColumn { Header = "PIN", Binding = new System.Windows.Data.Binding(nameof(Customer.Pin)), Width = 70 });
        gridCustomers.ItemsSource = _all;
    }

    private void Search_Click(object sender, RoutedEventArgs e)
    {
        var q = txtSearch.Text.Trim();
        var rows = _all.Where(c => q.Length == 0 || c.Name.Contains(q, StringComparison.OrdinalIgnoreCase) || c.Company.Contains(q, StringComparison.OrdinalIgnoreCase)).ToList();
        gridCustomers.ItemsSource = rows;
        lblCount.Text = $"{rows.Count} customers";
    }

    private void Grid_SelectionChanged(object sender, SelectionChangedEventArgs e)
    {
        if (gridCustomers.SelectedItem is not Customer c) return;
        _current = c;
        txtName.Text = c.Name;
        txtEmail.Text = c.Email;
        cmbStatus.SelectedIndex = Array.IndexOf(Customer.Statuses, c.Status);
        chkVip.IsChecked = false;
        dpRenewal.SelectedDate = null;
        lblSaved.Text = "";
    }

    private void Save_Click(object sender, RoutedEventArgs e)
    {
        // Sample only: a real app must not write where a text box says. It would pick the folder itself.
        var dir = txtOutDir.Text.Trim();
        if (dir.Length == 0 || !Path.IsPathFullyQualified(dir))
        {
            lblSaved.Text = "Enter a folder in Save to.";
            return;
        }
        Directory.CreateDirectory(dir);
        var json = JsonSerializer.Serialize(new
        {
            id = _current?.Id,
            name = txtName.Text,
            email = txtEmail.Text,
            status = (cmbStatus.SelectedItem as ComboBoxItem)?.Content as string,
            vip = chkVip.IsChecked == true,
            renewal = dpRenewal.SelectedDate?.ToString("yyyy-MM-dd"),
        });
        File.WriteAllText(Path.Combine(dir, "customer.json"), json);
        lblSaved.Text = "Saved customer.json";
    }
}
