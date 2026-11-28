import { expect, test } from "bun:test"
import { isPublicAddress } from "@audit/infrastructure/address"

test.each([
  "198.18.0.1",
  "198.19.255.254",
  "192.0.0.8",
  "224.0.0.1",
  "239.255.255.250",
  "240.0.0.1",
  "255.255.255.255",
  "ff02::1",
  "ff05::1:3",
  "64:ff9b::a00:1",
  "64:ff9b::7f00:1",
  "64:ff9b::c0a8:101",
  "64:ff9b:1::a00:1",
  "2002:a00:1::",
  "2002:7f00:1::1",
  "2002:a9fe:a9fe::",
])("%s is not public", (address) => {
  expect(isPublicAddress(address)).toBe(false)
})

test.each([
  "93.184.216.34",
  "198.20.0.1",
  "192.0.1.1",
  "223.255.255.255",
  "2606:4700::1111",
  "64:ff9b::5db8:d822",
  "2002:5db8:d822::1",
])("%s is public", (address) => {
  expect(isPublicAddress(address)).toBe(true)
})
