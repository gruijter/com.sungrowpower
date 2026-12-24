# Sungrow

Clean Power for All

Connect your Sungrow Inverter to Homey and get detailed insights into your solar energy production and battery usage.
Monitor your current power output, as well as your daily, monthly, yearly, and total generation. With the Sungrow app for Homey, you can use this data to optimize your energy usage, create Flows, and keep track of your system's performance — all in one place.

Local connection (Modbus TCP): the inverter, battery and grid meter of a Sungrow hybrid inverter (SH series) can also be added without the cloud. Choose the device marked '(Modbus)'. These update every 15 seconds. This needs a WiNet-S or WiNet-S2 dongle, connected by network cable to the dongle's Ethernet port. Turn on Modbus TCP (port 502) in the iSolarCloud app first, and give the dongle a fixed IP address in your router. Other connections (iHomeManager, older Wi-Fi dongles, other Modbus modules) are not supported. Homey can control the battery (charge, discharge, SoC limits). It can also limit the inverter's output and grid export. Another energy manager or VPP must not control the battery at the same time. Do not add the same inverter through both the cloud and Modbus, or Homey Energy counts it twice.

Battery and solar values are on the AC side. Where the inverter does not measure that, the app calculates it; the DC values are shown separately. Values marked (DC) have no AC figure.
