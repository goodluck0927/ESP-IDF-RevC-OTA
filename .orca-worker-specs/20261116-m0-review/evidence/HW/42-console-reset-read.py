import serial, time
from esp_pylib.serial_reset import hard_reset
s=serial.Serial('COM3',115200,timeout=.2)
s.reset_input_buffer()
hard_reset(s,hold_delay=0.2,post_release_delay=0.2)
end=time.time()+30
out=open(r'.orca-worker-specs\20261116-m0-review\evidence\HW\42-console-default-wifi-sta-reset.txt','wb')
while time.time()<end:
    data=s.read(65536)
    if data: out.write(data); out.flush()
out.close(); s.close()
