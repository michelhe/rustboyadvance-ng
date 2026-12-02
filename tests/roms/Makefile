DEVKITPRO ?= /opt/devkitpro
DEVKITARM ?= $(DEVKITPRO)/devkitARM
CC        := $(DEVKITARM)/bin/arm-none-eabi-gcc
OBJCOPY   := $(DEVKITARM)/bin/arm-none-eabi-objcopy
GBAFIX    := $(DEVKITPRO)/tools/bin/gbafix
CFLAGS    := -mcpu=arm7tdmi -mtune=arm7tdmi -mthumb-interwork -O2 -Wall -Wextra -I. -specs=gba.specs

SRCS := $(wildcard *.c)
ROMS := $(SRCS:.c=.gba)

all: $(ROMS)

%.gba: %.c gba_test.h
	$(CC) $(CFLAGS) $< -o $*.elf
	$(OBJCOPY) -O binary $*.elf $@
	$(GBAFIX) $@
	rm -f $*.elf

clean:
	rm -f *.elf *.gba

.PHONY: all clean
