param([string]$TaskName = 'Terminal FYERS Collector')
Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false
