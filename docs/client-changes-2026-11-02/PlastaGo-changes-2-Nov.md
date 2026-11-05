# PlastaGo — changes from your 2 November email and call

This document lists every change from your email of 2 November (the marked-up invoice and certificate, and the Monthly Pickup Volumes example) and the points we agreed on the call. Each change says what was needed, what we changed, and how to use it, with screenshots of the real screens.

The screenshots come from a demo copy with sample customers and jobs, not your live data.

## Summary

| | # | Change | Where to find it |
|---|---|---|---|
| **Brands, invoices & certificates** | 1 | Brands: each brand's logo, details and bank account in one place | Settings → Brands |
| | 2 | New invoice layout, with a link to the job's photos | Invoices → an invoice → PDF |
| | 3 | The payment wording matches each customer's own terms | Settings → Brands → Edit |
| | 4 | New certificate, with the weight in kilograms | Reports → Certificates |
| | 5 | GBCA member badge as an image, switched on per brand | Settings → Brands → Edit |
| **Customers** | 6 | Certificates by email or in the portal, to several people | Customers → a customer → Edit details |
| **Reports** | 7 | Monthly Pickup Volumes report, with an Excel download | Reports → Pickup volumes |
| **Booking & pricing** | 8 | Address suggestions while you type | Jobs → Create job, and Customer portal → Book a pickup |
| | 9 | Freight items you add and price yourself | Settings → Pricing → Freight items |
| **Sign-in** | 10 | Office staff sign in with a password and a code | The sign-in page, and Users |
| **Emails** | 11 | Change the wording of every email | Settings → Email templates |
| **Checks** | 12 | Fixes from our full check of every screen | Various |

## Brands, invoices & certificates

### 1. Brands: each brand's logo, details and bank account in one place

**What was needed:** Each brand needs its own logo, company details, bank account, invoice prefix and payment terms, printed on its own invoices and certificates.

**What we changed:** There is a new **Brands** tab in Settings. Each brand holds:

- its logo and GBCA badge
- brand name, company name, ABN, address, phone and email
- brand colour, used on its certificates and as the starting colour of a new invoice template
- invoice prefix, payment terms (days), payment wording and footer
- bank account
- the wording on its certificates

The company and bank details that used to sit under Invoicing have moved here. All brands share one run of invoice numbers, and each brand has its own prefix, for example PGA-104312. A brand's payment terms are the starting value for a new customer of that brand. Each customer keeps their own terms.

Only PlastaGo is set up today. When you add a second brand, the New customer form asks which brand the customer trades with. The old "Brand" switcher at the top of the screen is gone, because it didn't filter anything.

**How to use it (Super Admin):**

1. Go to **Settings → Brands**.
2. Click **Edit** on a brand, or **Add brand** for a new one. For a new brand, add it first, then upload its logo in the same window.
3. Upload the logo (PNG or JPEG, up to 2 MB). It saves straight away.
4. Check the company details, invoice prefix, payment terms, bank account and footer.
5. Click **Save changes**.
6. Click **Preview certificate** to see how this brand's certificate looks.

![Settings → Brands](screenshots/brands-01-list.png)

![Edit a brand: logo, GBCA badge and company details](screenshots/brands-02-form-1.png)

### 2. New invoice layout, with a link to the job's photos

**What was needed:** The invoice should follow your marked-up design and carry a link to the job's photos.

**What we changed:** Every new invoice now has:

- the brand's logo and company details at the top
- a band with the purchase order, the issue date, the due date and the job number
- the lines and totals
- the line **"Photos for this job are available at:"** followed by a link
- the brand's bank account and payment wording

The old automatic line "Please quote … as the payment reference" is gone. Your own payment wording replaces it, as in your mock-up.

The photo link opens a page showing the job's photos, with no sign-in. The link is long and random, so nobody can guess it. It never expires, so your customer's accounts team can still check a collection months later. The page shows the same photos the customer sees in their portal.

**How to use it:** There is nothing to do, because every new invoice has it. To see one, go to **Invoices**, open an invoice and click **PDF**. Click the link in the PDF to open the photos.

![The new invoice](screenshots/invoice-01-pdf.png)

*In the demo the link starts with localhost. On the live site it starts with erp.plastago.com.au.*

![The photo page the link opens, with no sign-in](screenshots/invoice-02-photo-page.png)

*The demo uses example pictures in place of real site photos.*

### 3. The payment wording matches each customer's own terms

**What was needed:** While checking the invoices, we found that the invoice said "Payment due within 7 days" even for customers on 30-day terms, while its due date was 30 days out.

**What we changed:** The brand's payment wording now takes **{days}**. Each invoice fills in that customer's own payment terms, so the wording always matches the due date. We have already changed your wording from "7 days" to "{days} days". In the invoice above, the customer is on 30-day terms, so it says "within 30 days" and is due on 3 December.

**How to use it (Super Admin):**

1. Go to **Settings → Brands** and click **Edit**.
2. Under **Payment terms wording**, write {days} where the number of days goes.
3. Click **Save changes**.

![Invoices and bank account on the brand](screenshots/brands-02-form-2.png)

### 4. New certificate, with the weight in kilograms

**What was needed:** The certificate should follow your marked-up design and show the weight in kilograms.

**What we changed:**

- It is now called the **Waste Diversion and Recycling Certificate**.
- The brand's logo, colour and company details are at the top.
- **Issued to** shows the customer and their address. **Collection** shows the site, the date and time it was collected, the pickup number and the PO.
- **Diverted from landfill** is in whole kilograms. It used to be tonnes, rounded to 0.1. The job size in m² is shown beside it.
- **Material & recycling outcome** is your own wording, set per brand.
- Then comes how it was weighed, the weighbridge docket and the tip date, followed by the signature.
- The email that carries the certificate uses the new name and the kilograms.

Certificates already issued keep the PDF they were issued with.

**How to use it (Super Admin, to change the wording):**

1. Go to **Settings → Brands** and click **Edit**.
2. Under **Certificates → Material & recycling outcome**, type your wording. Start a line with - for a bullet, and put \*\*two stars\*\* around words to make them bold. Click **Start from the standard wording** to begin from ours. If you leave it blank, the standard wording prints.
3. Click **Save changes**, then **Preview certificate** to check it.

**To see certificates (office):** go to **Reports → Certificates**. **View** opens the PDF and **Resend** emails it again.

![The new certificate](screenshots/certificate-01-pdf.png)

*The demo customer has no address saved, so only its name shows under Issued to.*

![GBCA badge and certificate wording on the brand](screenshots/brands-02-form-3.png)

![Reports → Certificates](screenshots/certificate-02-list.png)

### 5. GBCA member badge as an image, switched on per brand

**What was needed:** The GBCA member badge should print as an image rather than a line of text, and only when you choose.

**What we changed:** Each brand has a **GBCA badge** image and an on/off switch. When the switch is on, the badge prints on that brand's invoices and certificates. You upload a new badge each year.

**How to use it (Super Admin):**

1. Go to **Settings → Brands** and click **Edit**.
2. Under **GBCA badge**, click **Upload** and choose this year's badge (PNG or JPEG, up to 2 MB).
3. Switch on **Show the GBCA badge on invoices and certificates**.
4. Click **Save changes**.

The badge slot is at the top of the brand window (change 1), and the switch is in the picture under change 4.

## Customers

### 6. Certificates by email or in the portal, to several people

**What was needed:** Some customers want each certificate emailed. Others would rather download them from the portal. Some want them sent to more than one person.

**What we changed:** For a customer who receives certificates, you now choose **How certificates reach them**:

- **Email each certificate:** each address on the list gets its own email with the certificate attached.
- **Portal only — they download it:** nothing is emailed, and the certificate waits in their portal under Certificates.

**Recycling certificates emailed to** takes up to 5 addresses, separated by commas. **Resend** always emails, to the addresses on the list at the time. The same choices are on the New customer form, when converting a lead, and on the customer's own welcome form.

We also fixed an old problem: a certificate issued from the office could be emailed to a customer who doesn't receive certificates. That no longer happens.

**How to use it (office):**

1. Go to **Customers**, open a customer and click **Edit details**.
2. Tick **Receives certificates**.
3. Choose **How certificates reach them**.
4. Type the email addresses, separated by commas.
5. Click **Save changes**.

![Edit details: how certificates reach the customer](screenshots/delivery-01-options.png)

![The customer page shows where certificates go](screenshots/delivery-03-customer.png)

## Reports

### 7. Monthly Pickup Volumes report, with an Excel download

**What was needed:** The monthly Pickup Volumes report from your example: two charts and a list of every pickup, downloadable as Excel.

**What we changed:** **Reports → Pickup volumes** now has:

- **From** and **To** dates, **Customers** (one, several or all), **Zone** and **Driver**
- totals: pickups, square metres and kilograms collected
- the **Daily pickup volume (kg)** chart and the **Pickup volume by zone (kg)** chart
- **Site data**, with one row per pickup: customer, zone, pickup date, job ref (the PO), address, suburb, m² and weight, sorted by customer, then zone, then date
- **Download Excel**, which gives a sheet with your logo, the date range, both charts and the table, laid out like your example

We checked it against your August example, and it gives the same figures: 82 pickups and 38,078 kg (Sydney 24,490, Newcastle 8,469 and Wollongong 5,119).

The old per-customer summary on this tab has been replaced. Revenue per customer is still on the **Financial** tab.

**How to use it (office):**

1. Go to **Reports → Pickup volumes**.
2. Choose the **From** and **To** dates.
3. Click **Customers**, search, and tick one or more customers. Leave it on All customers to include everyone.
4. Read the totals and charts, and page through **Site data**.
5. Click **Download Excel**.

![Choosing two customers](screenshots/report-01-picker.png)

![The report, using your August example](screenshots/report-02-full.png)

*Your August example, loaded into the demo copy. Clarendon's pickups are on one test customer and Domaine's on another.*

## Booking & pricing

### 8. Address suggestions while you type

**What was needed:** Addresses should be suggested as you type, so they are spelled correctly and the suburb is picked for you.

**What we changed:** On **Create job** and on the portal's **Book a pickup**, the Street address box suggests real addresses from Google Maps once you have typed 3 letters. Picking one fills in the street and picks the suburb from your own suburb list, which sets the zone and the price. If the address is in a suburb you don't service, the form says so and leaves the suburb empty. You can still type an address by hand, for example in a new estate Google doesn't know yet.

**How to use it (office, and customers in the portal):**

1. Go to **Jobs → Create job**, or **Book a pickup** in the customer portal.
2. Start typing the street.
3. Click the right suggestion.
4. Check the suburb and its zone.

![Suggestions while typing](screenshots/address-01-office.png)

![After picking one: street and suburb filled in, zone Sydney](screenshots/address-02-office-picked.png)

![An address in a suburb you don't service](screenshots/address-03-unserviced.png)

![The same suggestions in the customer portal](screenshots/address-04-portal.png)

### 9. Freight items you add and price yourself

**What was needed:** You need to add your own freight items, not only the fixed five, and price them.

**What we changed:** **Settings → Pricing → Freight items** lists what a pickup can collect. You can add an item, rename it or switch it off. Each item is priced in one of two ways:

- **Set price per zone — like a hook bin:** you type a price for each zone on each rate card.
- **Plasterboard rate:** it uses the zone's m² rate or fixed weight charge.

The two plasterboard items, bagged and hand load, are what the customer portal books, so they can't be switched off.

A set-price item is offered to a customer only once their rate card has a price for it. On a rate card's **New schedule**, each zone has one price box per set-price item. Leave a box blank if that customer isn't offered the item. **Create job** lists the items. Booking these other items is for the office only; the portal still books bagged or hand load. Renaming an item changes what Create job and new invoices say. Invoices already raised keep their wording.

**How to use it (Super Admin):**

1. Go to **Settings → Pricing → Freight items** and click **Add freight item**.
2. Type the name, choose **How it is priced**, and click **Add freight item**.
3. For a set price, go to **Rate cards**, click **New schedule** on the customer's rate card, type the price in each zone, and click **Issue schedule**.
4. The office now sees it under **Freight item** on Create job.

![Settings → Pricing → Freight items](screenshots/freight-01-list.png)

![Adding a freight item](screenshots/freight-02-add.png)

![A price box per set-price item, per zone](screenshots/freight-03-schedule.png)

*Example prices typed in for the picture.*

![Choosing the freight item on Create job](screenshots/freight-04-create-job.png)

## Sign-in

### 10. Office staff sign in with a password and a code

**What was needed:** Office staff should sign in with a password as well as a code, with the option to trust their own computer.

**What we changed:**

- Everyone who uses the office screens signs in with their work email and password, then a 6-digit code we email them.
- Ticking **Trust this PC for 7 days** means that computer needs only the password for the next 7 days. Don't tick it on a shared computer.
- Customers and drivers still sign in with a code only, using **Customer or driver? Use a code**.
- **Forgot password, or new here?** emails a link to set a password. The link works once, for 30 minutes. A link sent by the Super Admin works for 72 hours.
- A password needs at least 10 characters. Very common passwords, and passwords made from your email address, are refused. A short phrase of three unrelated words is easy to remember and hard to guess.
- After 5 wrong passwords in a row, the account is locked for 15 minutes and its owner gets an email.
- Changing a password signs that person out everywhere and forgets their trusted computers.
- Someone who is also a driver still signs in to the driver app with a code. A code on its own never opens the office screens.
- Every office user now needs an email address.

**How to use it (office staff):**

1. On the sign-in page, the first time, click **Forgot password, or new here?**, type your work email and click **Email me a link**.
2. Open the email and click the link. Type your new password twice and click **Save password**.
3. Sign in with your email and password, then type the code from the email. On your own computer, tick **Trust this PC for 7 days**.

**For the Super Admin:** go to **Users**, open the **…** menu next to a person, and click **Send password link**.

<p class="pair"><img src="screenshots/login-01-sign-in.png" alt="Sign in"> <img src="screenshots/login-02-code.png" alt="The code, and Trust this PC for 7 days"></p>

*Left: sign in with email and password. Right: the code, and Trust this PC for 7 days.*

<p class="pair"><img src="screenshots/login-03-forgot-sent.png" alt="Forgot password, or new here?"> <img src="screenshots/login-04-set-password.png" alt="Set your password"></p>

*Left: after Forgot password, or new here?. Right: the page the emailed link opens.*

![Users → Send password link](screenshots/login-05-users.png)

## Emails

### 11. Change the wording of every email

**What was needed:** You want to change the wording of the emails yourselves.

**What we changed:** **Settings → Email templates** lists all 24 emails, plus the footer that goes on every email. They are grouped by who receives them: customers, the office, drivers, and sign-in and access. For each email you can change:

- the **Subject**
- the **Email** text
- the **Button** text

**Details you can drop in**, such as {{siteName}} or {{jobNumber}}, are filled in for each job. Click one to add it. A blank line starts a new paragraph, and \*\*two stars\*\* make words bold. If a detail is empty for a job (no PO, for example), the paragraph it sits in is left out.

A preview with sample details updates as you type. **Send a test to me** emails the draft to you, and **Reset to default** puts our wording back. Emails you have changed are marked **Edited** in the list. An email that carries a sign-in code or a link must keep it, or it won't save. There is one set of emails for all brands, and {{brandName}} puts in the brand's name. Text messages (SMS) are not on this screen; it covers emails only. A saved change reaches every email within a minute.

**How to use it (Super Admin):**

1. Go to **Settings → Email templates**.
2. Pick an email on the left.
3. Change the subject, the text or the button, and watch the preview.
4. Click **Send a test to me** to see it in your own inbox.
5. Click **Save changes**.

![Settings → Email templates](screenshots/emails-01-editor.png)

## Checks

### 12. Fixes from our full check of every screen

**What was needed:** Once everything was built, we went through every screen as every type of user, and ran a complete job from booking to certificate.

**What we changed:** We fixed what we found:

- The customer's pickup page now shows its certificate, with a link to their certificates.
- The street is no longer printed twice on the certificate and on the photo page.
- After booking, the portal used to say the customer would get a text when a driver was assigned. We don't send that text, so it now says "We will let you know when the driver is on the way."
- Photo and pre-start times in the driver app always show Sydney time, whatever the phone is set to.
- The payment wording now matches each customer's own terms (change 3).

![A finished pickup in the customer portal, with its certificate](screenshots/fixes-01-portal-job.png)

<div class="page"></div>

## What we need from you

1. **Your brand details:** go to Settings → Brands → Edit PlastaGo. Upload your logo, then check the ABN, address, bank account, payment wording and footer. They print on every invoice and certificate.
2. **This year's GBCA badge:** upload it on the brand and switch it on, or send it to us.
3. **Certificate wording:** check the Material & recycling outcome wording on the brand.
4. **Prices for set-price freight items:** type them on each customer's rate card with a New schedule. Until then, those items aren't offered to that customer.
5. **Office passwords on release day:** each office person uses "Forgot password, or new here?" on the sign-in page, or you send them a link from Users. Every office user needs an email address on their user.

## Coming next / waiting on you

- **Photos on Android phones:** the problem is in the driver phone app, and the mobile app developer is fixing it.
- **Zones, out-of-area and bags:** a short note explaining how zones, out-of-area pickups and bag charges work today.

## Notes

- **Address suggestions:** they start once our DevOps team switches on Google's address service for PlastaGo. Until then, the address box works as it does today, with typing only.
- **The photo link:** on the live site, the link on an invoice starts with erp.plastago.com.au.
- **Invoices and certificates already sent** keep the PDF they were sent with.
- **Going live:** when we release these changes, we run a one-off update on our side. Your company and bank details move into Settings → Brands, the payment wording gets {days}, certificate figures move to kilograms, each customer's certificate email moves to the new list, and your five freight items move to the new list with their hook-bin prices. There is nothing you need to do, except office staff setting their passwords on day one.
