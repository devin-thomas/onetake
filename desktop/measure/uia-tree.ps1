# What Narrator reads: the window's UI Automation tree, walked from outside the app with no input
# sent. Prints every control with its role and name, and fails when a control a person can use
# (button, edit, check box, radio, slider, combo box, list item, link) has no name.
#
#   measure\uia-tree.ps1 -ProcessId 1234 [-Out tree.json]
#
# Chromium builds its accessibility tree only when an assistive client asks for it; the first
# walk is that request, so the script waits and walks again until the page's controls appear.
param(
  [Parameter(Mandatory)][int]$ProcessId,
  [string]$Out,
  [int]$TimeoutSeconds = 20
)
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes
$A = [System.Windows.Automation.AutomationElement]
$C = [System.Windows.Automation.ControlType]
$usable = @($C::Button, $C::Edit, $C::CheckBox, $C::RadioButton, $C::Slider, $C::ComboBox, $C::ListItem, $C::Hyperlink, $C::MenuItem)

function Walk($element, [int]$depth, $list) {
  $walker = [System.Windows.Automation.TreeWalker]::ControlViewWalker
  $child = $walker.GetFirstChild($element)
  while ($null -ne $child) {
    $c = $child.Current
    if (-not $c.IsOffscreen) {
      $list.Add([pscustomobject]@{ depth = $depth; role = ($c.ControlType.ProgrammaticName -replace '^ControlType\.', ''); name = $c.Name; enabled = $c.IsEnabled; keyboard = $c.IsKeyboardFocusable; usable = $usable -contains $c.ControlType })
    }
    if ($depth -lt 40) { Walk $child ($depth + 1) $list }
    $child = $walker.GetNextSibling($child)
  }
}

$deadline = (Get-Date).AddSeconds($TimeoutSeconds)
$condition = New-Object System.Windows.Automation.PropertyCondition($A::ProcessIdProperty, $ProcessId)
do {
  $windows = $A::RootElement.FindAll([System.Windows.Automation.TreeScope]::Children, $condition)
  $list = [System.Collections.Generic.List[object]]::new()
  foreach ($w in $windows) {
    $list.Add([pscustomobject]@{ depth = 0; role = 'Window'; name = $w.Current.Name; enabled = $true; keyboard = $false; usable = $false })
    Walk $w 1 $list
  }
  $controls = @($list | Where-Object usable)
  # The caption buttons are the system's; the page's controls are inside its Document.
  if (@($list | Where-Object role -eq 'Document').Count -gt 0 -and $controls.Count -ge 6) { break }
  Start-Sleep -Milliseconds 500
} while ((Get-Date) -lt $deadline)

$unnamed = @($controls | Where-Object { [string]::IsNullOrWhiteSpace($_.name) })
foreach ($e in $list) { '{0}{1} "{2}"{3}' -f ('  ' * $e.depth), $e.role, $e.name, ($(if (-not $e.enabled) { ' (disabled)' } else { '' })) }
"usable controls: $($controls.Count); without a name: $($unnamed.Count)"
if ($Out) { [pscustomobject]@{ at = (Get-Date).ToString('o'); processId = $ProcessId; controls = $controls.Count; unnamed = $unnamed; tree = $list } | ConvertTo-Json -Depth 5 | Set-Content -Encoding utf8 $Out }
if (@($list | Where-Object role -eq 'Document').Count -eq 0) { Write-Error 'The page''s controls never appeared in the UI Automation tree.'; exit 1 }
if ($unnamed.Count -gt 0) { exit 1 }
