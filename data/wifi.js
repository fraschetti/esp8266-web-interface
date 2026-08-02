var wifi = {

	/** @brief submit either the AP or Station wifi settings form. Neither form's
	 * "Modify" button actually submitted anything before this -- both called
	 * functions ("ui.wifiStationForm"/"wifi.wifiStationForm") that didn't exist.
	 * If setting a new AP password shorter than WPA2's 8-character minimum,
	 * confirm with the user rather than silently blocking them -- someone may
	 * already have a short password from before this check existed and should
	 * still be able to keep using it if they choose to. */
	wifiStationForm: function(formId)
	{
		var form = document.getElementById(formId);
		var apPasswordField = form.querySelector('input[name="apPW"]');
		if (apPasswordField && apPasswordField.value.length > 0 && apPasswordField.value.length < 8) {
			var proceed = confirm('This password is shorter than the 8 characters WPA2 requires. Some devices may be unable to connect, or the access point may end up open/unsecured. Continue anyway?');
			if (!proceed) return;
		}
		form.submit();
	},

	populateWiFiTab: function()
	{
		var wifiTab = document.getElementById("wifi");
		var wifiFetchRequest = new XMLHttpRequest();
		wifiFetchRequest.onload = function()
		{
			wifiTab.innerHTML = this.responseText;
		}
		wifiFetchRequest.open("GET", "/wifi");
		wifiFetchRequest.send();
	},

}