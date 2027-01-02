# push.ps1 - shows the branch and changed files, then commits and pushes once you type a message.
# Ctrl+C (or an empty message) cancels: nothing is staged, committed or pushed.

$repo = "https://github.com/satwikmishra1107/110-Dashboard"

if (!(Test-Path ".git")) {
    Write-Host "Initializing Git repository..."
    git init
    git branch -M main
    git remote add origin $repo
}

$branch = git branch --show-current
if (!$branch) {
    Write-Host "You're not on a branch. Switch to one first, e.g. git switch main" -ForegroundColor Red
    exit 1
}

Write-Host ""
Write-Host "Branch: $branch" -ForegroundColor Cyan

$changes = @(git status --short --untracked-files=all)

if ($changes.Count -eq 0) {
    Write-Host "No changed files to commit."
    $answer = Read-Host "Push commits already made on '$branch'? (y/n)"
    if ($answer -ne "y") { Write-Host "Cancelled."; exit 0 }
}
else {
    Write-Host "Files going into this commit ($($changes.Count)):"
    foreach ($change in $changes) {
        $color = "Yellow"                                      # M = changed, R = renamed
        if ($change -match '^(\?\?|A)') { $color = "Green" }   # ?? or A = new
        elseif ($change -match '^.?D') { $color = "Red" }      # D = deleted
        Write-Host "  $change" -ForegroundColor $color
    }
    Write-Host ""

    $message = Read-Host "Commit message (Ctrl+C to cancel)"
    if ([string]::IsNullOrWhiteSpace($message)) {
        Write-Host "No message, so nothing was committed."
        exit 0
    }

    git add --all
    if ($LASTEXITCODE -ne 0) { exit 1 }
    git commit -m "$message"
    if ($LASTEXITCODE -ne 0) { Write-Host "Commit failed, so nothing was pushed." -ForegroundColor Red; exit 1 }
}

git push -u origin $branch
if ($LASTEXITCODE -ne 0) { Write-Host "Push failed. Your commit is saved locally." -ForegroundColor Red; exit 1 }
Write-Host "Pushed to $branch." -ForegroundColor Green
