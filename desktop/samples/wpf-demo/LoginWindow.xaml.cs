using System.Windows;

namespace WpfDemo;

public partial class LoginWindow : Window
{
    public LoginWindow() => InitializeComponent();

    private void SignIn_Click(object sender, RoutedEventArgs e)
    {
        if (txtUser.Text != "clerk" || txtPassword.Password != "demo1234")
        {
            lblError.Text = "Unknown user or wrong password.";
            return;
        }
        // The main window opens before this one closes, so the application does not end in between.
        new MainWindow().Show();
        Close();
    }
}
